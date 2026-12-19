//
// Copyright Aliaksei Levin (levlam@telegram.org), Arseny Smirnov (arseny30@gmail.com) 2014-2025
//
// Distributed under the Boost Software License, Version 1.0.
//
#include "telegram-bot-api/WorkdirCleanupManager.h"

#ifndef WORKDIR_CLEANUP_CORE_ONLY
#include "telegram-bot-api/ClientParameters.h"
#endif

#include "td/utils/logging.h"
#include "td/utils/misc.h"
#include "td/utils/PathView.h"
#include "td/utils/port/path.h"
#include "td/utils/port/Stat.h"
#include "td/utils/Time.h"

#include <algorithm>
#include <chrono>
#include <filesystem>
#include <limits>
#include <system_error>
#include <thread>

namespace telegram_bot_api {
namespace {

// G16-09: minimum interval between non-periodic full-workdir scans. A full walk+stat over a large
// workdir is expensive, so the threshold re-check is throttled to this value instead of firing
// every 60s.
constexpr double THRESHOLD_CHECK_INTERVAL = 300.0;

struct Candidate {
  td::string path;
  td::int64 size;
  td::uint64 access_time;
};

bool default_delete_file(const td::string &path) {
  if (td::unlink(path).is_ok()) {
    return true;
  }
  // 删除失败时再看文件是否已经不在了：
  // TDLib 可能并发移除同一个文件（ENOENT），上一轮重试也可能已经成功。
  // 这种「目标已消失」必须视为清理成功——否则单个瞬时失败会中止整轮清理，
  // 磁盘持续增长直至触发 disk_emergency 主动停机。
  // 用 exists() 而不是解析 errno：td::unlink 在 POSIX 与 Windows 上
  // 返回的错误码语义不同，跨平台无法可靠匹配。
  // 注意 path 是 td::string（= std::string），没有 Slice 的 .str()；
  // u8path 可直接接受 std::string。
  std::error_code error;
  return !std::filesystem::exists(std::filesystem::u8path(path), error) && !error;
}

td::int64 get_free_space(td::Slice path) {
  std::error_code error;
  auto info = std::filesystem::space(std::filesystem::u8path(path.str()), error);
  if (error || info.available > static_cast<std::uintmax_t>(std::numeric_limits<td::int64>::max())) {
    return -1;
  }
  return static_cast<td::int64>(info.available);
}

// TDLib keeps its per-bot session, binlog and SQLite state files directly inside
// the bot subdirectory of the workdir. These are live database/control files, not
// media cache: removing them (POSIX permits deleting an open file) corrupts the bot
// session and can race with binlog rotation, which aborts the service. Media cache
// files never use these names/suffixes.
bool is_tdlib_persistent_file(td::Slice path) {
  auto file_name = td::PathView(path).file_name();
  if (file_name.empty()) {
    return false;
  }
  if (td::ends_with(file_name, ".binlog") || td::ends_with(file_name, ".binlog.new")) {
    return true;
  }
  return td::ends_with(file_name, ".sqlite") || td::ends_with(file_name, ".sqlite-wal") ||
         td::ends_with(file_name, ".sqlite-shm") || td::ends_with(file_name, ".sqlite-journal");
}

}  // namespace

td::int64 get_workdir_free_bytes(td::Slice workdir) {
  return get_free_space(workdir);
}

WorkdirSpaceCheck check_workdir_space(td::int64 free_bytes, td::int64 min_free_bytes, td::int64 file_size,
                                      td::int64 existing_local_size, td::int64 unknown_size_margin) {
  WorkdirSpaceCheck result;
  result.min_free_bytes = td::max<td::int64>(0, min_free_bytes);
  // Fail closed: without trustworthy disk information a new download must not be started, so that a
  // transient statvfs failure can never cause the workdir to be written past --workdir-min-free-bytes.
  if (free_bytes < 0) {
    return result;
  }
  result.free_space_known = true;
  result.free_bytes = free_bytes;
  if (file_size >= 0) {
    // A partially present local copy only needs its missing tail, so only that increment is charged.
    result.increment_bytes = td::max<td::int64>(0, file_size - td::max<td::int64>(0, existing_local_size));
  } else {
    result.unknown_size = true;
    result.increment_bytes = td::max<td::int64>(0, unknown_size_margin);
  }
  // required_bytes = min_free_bytes + increment_bytes, saturating instead of overflowing.
  if (result.increment_bytes > std::numeric_limits<td::int64>::max() - result.min_free_bytes) {
    result.required_bytes = std::numeric_limits<td::int64>::max();
  } else {
    result.required_bytes = result.min_free_bytes + result.increment_bytes;
  }
  result.allowed = result.free_bytes >= result.min_free_bytes &&
                   result.free_bytes - result.min_free_bytes >= result.increment_bytes;
  return result;
}

bool WorkdirDownloadBudget::reserve(td::int64 &held, td::int64 free_bytes, td::int64 min_free_bytes,
                                    td::int64 wanted) {
  if (wanted < 0 || held < 0 || free_bytes < 0 || min_free_bytes < 0) {
    return false;
  }
  const auto other = reserved_ - held;
  if (other < 0 || other > std::numeric_limits<td::int64>::max() - wanted) {
    return false;
  }
  const auto available = free_bytes < other ? -1 : free_bytes - other;
  if (!check_workdir_space(available, min_free_bytes, wanted, 0, 0).allowed) {
    return false;
  }
  reserved_ = other + wanted;
  held = wanted;
  return true;
}

void WorkdirDownloadBudget::reduce(td::int64 &held, td::int64 remaining) {
  if (remaining < held) {
    reserved_ -= held - remaining;
    held = remaining;
  }
}

bool is_workdir_cleanup_candidate(td::Slice workdir, td::Slice path) {
  if (workdir.empty() || path.empty()) {
    return false;
  }
  auto root = workdir.str();
  if (root.back() != TD_DIR_SLASH) {
    root += TD_DIR_SLASH;
  }
  auto candidate = path.str();
  if (!td::begins_with(candidate, root) || candidate == root) {
    return false;
  }
  auto relative = td::Slice(candidate).substr(root.size()).str();
  // 只拒绝真正的 ".." 路径分量：像 "a..b.tar.gz" 这类合法文件名不应被误判。
  td::size_t segment_start = 0;
  while (segment_start <= relative.size()) {
    auto segment_end = relative.find(TD_DIR_SLASH, segment_start);
    auto length = segment_end == td::string::npos ? relative.size() - segment_start : segment_end - segment_start;
    if (length == 2 && relative.compare(segment_start, 2, "..") == 0) {
      return false;
    }
    if (segment_end == td::string::npos) {
      break;
    }
    segment_start = segment_end + 1;
  }
  // Client stores the uploaded webhook certificate at <workdir>/<bot>/cert.pem.
  const auto bot_dir_end = relative.find(TD_DIR_SLASH);
  if (bot_dir_end != td::string::npos && relative.substr(bot_dir_end + 1) == "cert.pem") {
    return false;
  }
  // Never treat live TDLib session/binlog/database files as cache candidates.
  if (is_tdlib_persistent_file(candidate)) {
    return false;
  }
  return true;
}

bool delete_workdir_file_with_retries(const td::string &path, const WorkdirDeleteFunction &delete_file,
                                      td::int32 max_retries, td::int64 *sleep_budget_ms) {
  auto function = delete_file ? delete_file : WorkdirDeleteFunction(default_delete_file);
  for (td::int32 attempt = 0; attempt <= max_retries; attempt++) {
    if (function(path)) {
      return true;
    }
    if (attempt < max_retries) {
      auto delay_ms = static_cast<td::int64>(20) * (attempt + 1);
      if (sleep_budget_ms != nullptr) {
        if (*sleep_budget_ms <= 0) {
          // 本轮睡眠预算耗尽：剩余重试立即执行，避免阻塞 actor 线程
          continue;
        }
        delay_ms = td::min<td::int64>(delay_ms, *sleep_budget_ms);
        *sleep_budget_ms -= delay_ms;
      }
      if (delay_ms > 0) {
        std::this_thread::sleep_for(std::chrono::milliseconds(delay_ms));
      }
    }
  }
  return false;
}

WorkdirCleanupResult run_workdir_cleanup(const WorkdirCleanupConfig &config,
                                         const std::unordered_map<td::string, td::int32> &active_files,
                                         const WorkdirDeleteFunction &delete_file,
                                         td::int64 retry_sleep_budget_ms) {
  WorkdirCleanupResult result;
  td::vector<Candidate> candidates;
  auto now_nsec = static_cast<td::uint64>(std::chrono::duration_cast<std::chrono::nanoseconds>(
                                              std::chrono::system_clock::now().time_since_epoch())
                                              .count());
  // Both paths from the startup options are canonical and have a trailing separator.
  const bool nested_database = config.database_dir.size() > config.workdir.size() &&
                               td::begins_with(config.database_dir, config.workdir);
  auto database_path = td::Slice(config.database_dir);
  if (nested_database) {
    database_path.remove_suffix(1);
  }
  auto status = td::walk_path(config.workdir, [&](td::CSlice path, td::WalkPath::Type type) {
    if (type == td::WalkPath::Type::EnterDir && nested_database &&
        (path == database_path || path == config.database_dir)) {
      return td::WalkPath::Action::SkipDir;
    }
    if (type != td::WalkPath::Type::RegularFile || !is_workdir_cleanup_candidate(config.workdir, path)) {
      return td::WalkPath::Action::Continue;
    }
    auto stat = td::stat(path);
    if (stat.is_error() || !stat.ok().is_reg_) {
      return td::WalkPath::Action::Continue;
    }
    result.scanned_files++;
    result.scanned_bytes += td::max<td::int64>(0, stat.ok().size_);
    auto path_string = path.str();
    auto active = active_files.find(path_string);
    if (active == active_files.end() || active->second <= 0) {
      candidates.push_back({std::move(path_string), td::max<td::int64>(0, stat.ok().size_), stat.ok().atime_nsec_});
    }
    return td::WalkPath::Action::Continue;
  });
  if (status.is_error()) {
    LOG(ERROR) << "Failed to scan Telegram workdir: " << status;
  }

  result.threshold_cleanup = config.threshold_bytes > 0 && result.scanned_bytes >= config.threshold_bytes;
  std::sort(candidates.begin(), candidates.end(), [](const Candidate &left, const Candidate &right) {
    return left.access_time < right.access_time;
  });
  auto remaining = result.scanned_bytes;
  auto ttl_nsec = config.file_ttl > 0 ? static_cast<td::uint64>(config.file_ttl) * 1000000000ULL : 0;
  auto remaining_retry_sleep_ms = td::max<td::int64>(0, retry_sleep_budget_ms);
  for (const auto &candidate : candidates) {
    auto must_reduce = result.threshold_cleanup && remaining > config.target_bytes;
    auto expired = ttl_nsec > 0 && candidate.access_time <= now_nsec && now_nsec - candidate.access_time >= ttl_nsec;
    if (!must_reduce && !expired) {
      continue;
    }
    auto active = active_files.find(candidate.path);
    if (active != active_files.end() && active->second > 0) {
      continue;
    }
    if (!delete_workdir_file_with_retries(candidate.path, delete_file, 3, &remaining_retry_sleep_ms)) {
      // 单个文件删不掉只跳过它，不能中断整轮：最老的文件正被占用/权限异常时，
      // break 会让后面所有候选都不被清理，磁盘持续增长直至触发 disk_emergency。
      result.failed_files++;
      continue;
    }
    result.deleted_files++;
    result.deleted_bytes += candidate.size;
    remaining -= candidate.size;
  }
  result.free_bytes = get_free_space(config.workdir);
  const auto database_free_bytes = config.database_dir.empty() || config.database_dir == config.workdir
                                       ? result.free_bytes
                                       : get_free_space(config.database_dir);
  result.disk_emergency = config.min_free_bytes > 0 &&
                          (result.free_bytes < config.min_free_bytes ||
                           database_free_bytes < config.min_free_bytes);
  return result;
}

#ifndef WORKDIR_CLEANUP_CORE_ONLY
void WorkdirCleanupManager::retain_file(td::string path) {
  if (is_workdir_cleanup_candidate(config_.workdir, path)) {
    active_files_[std::move(path)]++;
  }
}

void WorkdirCleanupManager::release_file(td::string path) {
  auto it = active_files_.find(path);
  if (it == active_files_.end()) {
    return;
  }
  if (--it->second <= 0) {
    active_files_.erase(it);
  }
}

void WorkdirCleanupManager::trigger_threshold_check() {
  run_cleanup(false);
}

void WorkdirCleanupManager::start_up() {
  auto now = td::Time::now();
  next_periodic_cleanup_ = now;
  next_threshold_check_ = now;
  schedule_next();
}

void WorkdirCleanupManager::timeout_expired() {
  auto now = td::Time::now();
  auto periodic = now >= next_periodic_cleanup_;
  run_cleanup(periodic);
  if (periodic) {
    next_periodic_cleanup_ = now + config_.interval;
  }
  // G16-09: every full scan is a walk + stat over the whole workdir, which is expensive on large
  // directories. The non-periodic threshold re-check no longer runs every 60s; it is throttled to
  // THRESHOLD_CHECK_INTERVAL (5 minutes) so a large directory is scanned far less often. The
  // periodic scan (config_.interval, default 1h) still performs the authoritative cleanup.
  next_threshold_check_ = now + td::min(THRESHOLD_CHECK_INTERVAL, config_.interval);
  schedule_next();
}

void WorkdirCleanupManager::run_cleanup(bool periodic) {
  auto result = run_workdir_cleanup(config_, active_files_);
  shared_data_->workdir_bytes_.store(result.scanned_bytes, std::memory_order_relaxed);
  shared_data_->workdir_files_.store(result.scanned_files, std::memory_order_relaxed);
  shared_data_->workdir_cleanup_runs_.fetch_add(1, std::memory_order_relaxed);
  shared_data_->workdir_deleted_bytes_.fetch_add(result.deleted_bytes, std::memory_order_relaxed);
  LOG(INFO) << "Telegram workdir cleanup" << td::tag("periodic", periodic)
            << td::tag("threshold", result.threshold_cleanup) << td::tag("bytes", result.scanned_bytes)
            << td::tag("files", result.scanned_files) << td::tag("deleted_bytes", result.deleted_bytes)
            << td::tag("deleted_files", result.deleted_files) << td::tag("failed_files", result.failed_files)
            << td::tag("free_bytes", result.free_bytes);
  if (result.disk_emergency) {
    shared_data_->workdir_disk_emergency_.store(true, std::memory_order_release);
    shared_data_->workdir_shutdown_requested_.store(true, std::memory_order_release);
    LOG(ERROR) << "Telegram workdir disk space exhausted; service is shutting down"
               << td::tag("free_bytes", result.free_bytes) << td::tag("minimum_free_bytes", config_.min_free_bytes);
  }
}

void WorkdirCleanupManager::schedule_next() {
  set_timeout_at(td::min(next_periodic_cleanup_, next_threshold_check_));
}
#endif

}  // namespace telegram_bot_api
