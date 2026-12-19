//
// Copyright Aliaksei Levin (levlam@telegram.org), Arseny Smirnov (arseny30@gmail.com) 2014-2025
//
// Distributed under the Boost Software License, Version 1.0.
//
#include "telegram-bot-api/WorkdirCleanupManager.h"

#include "td/net/SslCtx.h"
#include "td/utils/filesystem.h"
#include "td/utils/port/path.h"
#include "td/utils/tests.h"

#include <chrono>
#include <filesystem>
#include <limits>
#include <string>
#include <thread>
#include <unordered_map>

namespace {

struct TempWorkdir {
  td::string path;

  TempWorkdir() {
    path = td::mkdtemp(td::get_temporary_dir(), "telegram-workdir-test-").move_as_ok();
    if (path.back() != TD_DIR_SLASH) {
      path += TD_DIR_SLASH;
    }
  }
  ~TempWorkdir() {
    td::rmrf(path).ignore();
  }

  td::string file(td::Slice name, td::Slice content) const {
    auto result = path + name.str();
    td::write_file(result, content).ensure();
    return result;
  }
};

telegram_bot_api::WorkdirCleanupConfig config_for(const TempWorkdir &dir) {
  telegram_bot_api::WorkdirCleanupConfig config;
  config.workdir = dir.path;
  config.threshold_bytes = 1;
  config.target_bytes = 0;
  config.interval = 60;
  config.file_ttl = 0;
  config.min_free_bytes = 1;
  return config;
}

}  // namespace

TEST(WorkdirCleanup, RejectsEscapingPaths) {
  TempWorkdir dir;
  ASSERT_TRUE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "bot/files/a"));
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path));
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "../outside"));
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, "outside"));
}

TEST(WorkdirCleanup, RetriesDeletionThreeTimesThenSucceeds) {
  td::int32 attempts = 0;
  ASSERT_TRUE(telegram_bot_api::delete_workdir_file_with_retries(
      "candidate", [&](const td::string &) { return ++attempts == 4; }, 3));
  ASSERT_EQ(4, attempts);
}

TEST(WorkdirCleanup, RetrySleepBudgetIsCappedPerRound) {
  td::int64 budget = 20;
  td::int32 attempts = 0;
  ASSERT_FALSE(telegram_bot_api::delete_workdir_file_with_retries(
      "candidate", [&](const td::string &) { attempts++; return false; }, 3, &budget));
  ASSERT_EQ(4, attempts);
  ASSERT_EQ(0, budget);
}

TEST(WorkdirCleanup, ManyFailedDeletionsDoNotSleepUnbounded) {
  TempWorkdir dir;
  for (int i = 0; i < 20; i++) {
    dir.file("undeletable-" + std::to_string(i), "data");
  }
  td::int32 attempts = 0;
  auto started = std::chrono::steady_clock::now();
  auto result = telegram_bot_api::run_workdir_cleanup(
      config_for(dir), {}, [&](const td::string &) {
        attempts++;
        return false;
      }, 30);
  auto elapsed_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now() - started).count();
  ASSERT_EQ(20, result.failed_files);
  ASSERT_EQ(80, attempts);  // 20 个文件仍各尝试 4 次
  // 旧实现每个失败文件睡满 120ms 会阻塞约 2.4s；预算上限后总计仅约 30ms。
  ASSERT_TRUE(elapsed_ms < 1000);
}

TEST(WorkdirCleanup, ContinuesRoundAfterFailedDeletion) {
  TempWorkdir dir;
  dir.file("a", "aaaa");
  dir.file("b", "bbbb");
  td::int32 attempts = 0;
  auto result = telegram_bot_api::run_workdir_cleanup(
      config_for(dir), {}, [&](const td::string &) {
        attempts++;
        return false;
      });
  // 每个候选各自重试 max_retries+1 = 4 次，且单个失败**不中断整轮**：
  // 否则最老的那个文件删不掉时，后面所有候选都不会被清理，磁盘持续增长。
  ASSERT_EQ(8, attempts);
  ASSERT_EQ(2, result.failed_files);
  ASSERT_EQ(0, result.deleted_files);
}

TEST(WorkdirCleanup, SkipsActiveFileUntilNextRound) {
  TempWorkdir dir;
  auto active = dir.file("active", "active-data");
  auto idle = dir.file("idle", "idle-data");
  std::unordered_map<td::string, td::int32> active_files{{active, 1}};
  auto first = telegram_bot_api::run_workdir_cleanup(config_for(dir), active_files);
  ASSERT_EQ(1, first.deleted_files);
  ASSERT_TRUE(td::stat(active).is_ok());
  ASSERT_TRUE(td::stat(idle).is_error());

  auto second = telegram_bot_api::run_workdir_cleanup(config_for(dir), {});
  ASSERT_EQ(1, second.deleted_files);
  ASSERT_TRUE(td::stat(active).is_error());
}

TEST(WorkdirCleanup, SeparateMediaRootSkipsNestedDatabaseDirectory) {
  TempWorkdir media;
  auto config = config_for(media);
  config.database_dir = media.path + "state" + TD_DIR_SLASH;
  td::mkpath(config.database_dir, 0700).ensure();
  auto state = media.file("state/tdlib-state", "keep private bot state");
  auto idle = media.file("expired-photo", "drop cached media");
  auto active = media.file("active-video", "retain active stream");

  auto result = telegram_bot_api::run_workdir_cleanup(config, {{active, 1}});
  ASSERT_EQ(2, result.scanned_files);
  ASSERT_EQ(1, result.deleted_files);
  ASSERT_TRUE(td::stat(state).is_ok());
  ASSERT_TRUE(td::stat(active).is_ok());
  ASSERT_TRUE(td::stat(idle).is_error());
}

TEST(WorkdirCleanup, ThresholdDoesNotRejectOrDeleteActiveFile) {
  TempWorkdir dir;
  auto active = dir.file("active", "0123456789");
  auto config = config_for(dir);
  config.threshold_bytes = 5;
  config.target_bytes = 1;
  auto result = telegram_bot_api::run_workdir_cleanup(config, {{active, 2}});
  ASSERT_TRUE(result.threshold_cleanup);
  ASSERT_EQ(0, result.deleted_files);
  ASSERT_TRUE(td::stat(active).is_ok());
}

TEST(WorkdirCleanup, SpaceCheckKnownSize) {
  using telegram_bot_api::check_workdir_space;
  constexpr td::int64 GIB = 1LL << 30;

  // free - min_free >= increment.
  auto ok = check_workdir_space(2 * GIB, GIB, GIB / 2, 0, 0);
  ASSERT_TRUE(ok.allowed);
  ASSERT_TRUE(ok.free_space_known);
  ASSERT_FALSE(ok.unknown_size);
  ASSERT_EQ(GIB / 2, ok.increment_bytes);
  ASSERT_EQ(GIB + GIB / 2, ok.required_bytes);

  // Exactly on the boundary is allowed.
  ASSERT_TRUE(check_workdir_space(GIB + GIB / 2, GIB, GIB / 2, 0, 0).allowed);
  // One byte short is rejected.
  ASSERT_FALSE(check_workdir_space(GIB + GIB / 2 - 1, GIB, GIB / 2, 0, 0).allowed);

  // An existing local copy only charges the missing tail.
  auto partial = check_workdir_space(GIB + GIB / 2, GIB, GIB, GIB / 2, 0);
  ASSERT_TRUE(partial.allowed);
  ASSERT_EQ(GIB / 2, partial.increment_bytes);
  ASSERT_EQ(GIB + GIB / 2, partial.required_bytes);
  // A complete local copy needs no extra space at all.
  auto complete = check_workdir_space(GIB, GIB, GIB, GIB, 0);
  ASSERT_TRUE(complete.allowed);
  ASSERT_EQ(0, complete.increment_bytes);
  // existing_local_size larger than the file must not produce a negative increment.
  ASSERT_EQ(0, check_workdir_space(GIB, GIB, 10, 100, 0).increment_bytes);
}

TEST(WorkdirCleanup, SpaceCheckUnknownSizeUsesMargin) {
  using telegram_bot_api::check_workdir_space;
  constexpr td::int64 MIB = 1LL << 20;

  auto ok = check_workdir_space(3 * MIB, MIB, -1, 0, MIB);
  ASSERT_TRUE(ok.allowed);
  ASSERT_TRUE(ok.unknown_size);
  ASSERT_EQ(MIB, ok.increment_bytes);
  ASSERT_EQ(2 * MIB, ok.required_bytes);

  // The margin must be reserved on top of min_free_bytes.
  ASSERT_FALSE(check_workdir_space(2 * MIB - 1, MIB, -1, 0, MIB).allowed);
}

TEST(WorkdirCleanup, SpaceCheckFailsClosedWithoutDiskInfo) {
  using telegram_bot_api::check_workdir_space;

  // Unknown free space is always rejected, for both known and unknown file sizes.
  auto known = check_workdir_space(-1, 0, 1, 0, 0);
  ASSERT_FALSE(known.allowed);
  ASSERT_FALSE(known.free_space_known);
  ASSERT_EQ(-1, known.free_bytes);

  auto unknown = check_workdir_space(-1, 0, -1, 0, 1);
  ASSERT_FALSE(unknown.allowed);
  ASSERT_FALSE(unknown.free_space_known);
}

TEST(WorkdirCleanup, SpaceCheckClampsAndSaturates) {
  using telegram_bot_api::check_workdir_space;
  constexpr td::int64 MAX = std::numeric_limits<td::int64>::max();

  // A negative minimum free space is clamped to zero.
  auto clamped = check_workdir_space(10, -5, 4, 0, 0);
  ASSERT_TRUE(clamped.allowed);
  ASSERT_EQ(0, clamped.min_free_bytes);
  ASSERT_EQ(4, clamped.required_bytes);

  // An overflowing required size saturates instead of wrapping to a small value.
  auto saturated = check_workdir_space(MAX, MAX, MAX, 0, 0);
  ASSERT_EQ(MAX, saturated.required_bytes);
  ASSERT_FALSE(saturated.allowed);  // The true requirement exceeds INT64_MAX.
  auto short_free = check_workdir_space(MAX - 1, MAX, MAX, 0, 0);
  ASSERT_EQ(MAX, short_free.required_bytes);
  ASSERT_FALSE(short_free.allowed);
}

TEST(WorkdirCleanup, RealFreeSpaceIsUsable) {
  TempWorkdir dir;
  auto free_bytes = telegram_bot_api::get_workdir_free_bytes(dir.path);
  if (free_bytes >= 0) {
    ASSERT_TRUE(telegram_bot_api::check_workdir_space(free_bytes, 0, 0, 0, 0).allowed);
  }
}

TEST(WorkdirCleanup, PersistentFilesAreNotCandidates) {
  TempWorkdir dir;
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "td.binlog"));
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "td_test.binlog"));
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "td.binlog.new"));
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "db.sqlite"));
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "db.sqlite-wal"));
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "db.sqlite-shm"));
  ASSERT_FALSE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "db.sqlite-journal"));
  ASSERT_TRUE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "bot/files/a"));
  ASSERT_TRUE(telegram_bot_api::is_workdir_cleanup_candidate(dir.path, dir.path + "photo.jpg"));
}

TEST(WorkdirCleanup, ProtectsTdlibPersistentFilesWhileCleaningMedia) {
  TempWorkdir dir;
  auto photo = dir.file("photo.jpg", "media-bytes");
  auto binlog = dir.file("td.binlog", "binlog-bytes");
  auto binlog_new = dir.file("td.binlog.new", "binlog-new-bytes");
  auto sqlite = dir.file("db.sqlite", "sqlite-bytes");
  auto sqlite_wal = dir.file("db.sqlite-wal", "wal-bytes");
  auto sqlite_shm = dir.file("db.sqlite-shm", "shm-bytes");

  auto result = telegram_bot_api::run_workdir_cleanup(config_for(dir), {});
  ASSERT_EQ(1, result.deleted_files);
  ASSERT_TRUE(td::stat(photo).is_error());
  ASSERT_TRUE(td::stat(binlog).is_ok());
  ASSERT_TRUE(td::stat(binlog_new).is_ok());
  ASSERT_TRUE(td::stat(sqlite).is_ok());
  ASSERT_TRUE(td::stat(sqlite_wal).is_ok());
  ASSERT_TRUE(td::stat(sqlite_shm).is_ok());
}

TEST(WorkdirCleanup, KeepsPerBotCertificateForBothCleanupPolicies) {
  // Public, self-signed test certificate. Reopen it with the same TLS loader used by WebhookActor.
  const td::Slice pem = R"PEM(-----BEGIN CERTIFICATE-----
MIIBjTCCATOgAwIBAgIUc7BnT6bFKR9pBFZPCU9+jC3wJJkwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRdGd0Yy1jbGVhbnVwLXRlc3QwHhcNMjYxMTIxMTE0NTU0WhcN
MzYxMTE4MTE0NTU0WjAcMRowGAYDVQQDDBF0Z3RjLWNsZWFudXAtdGVzdDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABCXYXYLrbBSN8lqTqBygO9MPDUrKMKDJUSAD
1iTMHmZLnAIcfcK03/vFfsfxrZOj6dKDn5dQUfeUg5ZpAkHUiPWjUzBRMB0GA1Ud
DgQWBBSDPFXj+u4tyVnINE+kNXBSlImVRzAfBgNVHSMEGDAWgBSDPFXj+u4tyVnI
NE+kNXBSlImVRzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIQD3
QrtX/Lb7M7HHU06cLkXL7cF/jiRPDOOcnVJ7ngMSkwIgBX+Y0ISwnr+905NiVp5r
JLsZNjMCRDJvsGLLEbhSWIU=
-----END CERTIFICATE-----
)PEM";
  for (bool ttl : {false, true}) {
    TempWorkdir dir;
    auto bot = std::filesystem::u8path(dir.path) / "bot";
    std::filesystem::create_directories(bot / "documents");
    auto cert = (bot / "cert.pem").string();
    auto media = (bot / "documents" / "cert.pem").string();
    td::write_file(cert, pem).ensure();
    td::write_file(media, "cache").ensure();
    auto config = config_for(dir);
    if (ttl) {
      config.threshold_bytes = 0;
      config.file_ttl = 1;
      std::this_thread::sleep_for(std::chrono::milliseconds(1100));
    }
    auto result = telegram_bot_api::run_workdir_cleanup(config, {});
    ASSERT_EQ(1, result.deleted_files);
    ASSERT_TRUE(td::stat(media).is_error());
    ASSERT_EQ(pem.str(), td::read_file_str(cert).move_as_ok());
#if TD_HAVE_OPENSSL
    ASSERT_TRUE(td::SslCtx::create(cert, td::SslCtx::VerifyPeer::On).is_ok());
#endif
  }
}

TEST(WorkdirCleanup, ReservesRemainingBytesAcrossClientsAndReleasesOnce) {
  telegram_bot_api::WorkdirDownloadBudget budget;
  td::int64 first = 0, second = 0;
  ASSERT_TRUE(budget.reserve(first, 100, 20, 60));
  ASSERT_TRUE(budget.reserve(first, 100, 20, 60));
  ASSERT_FALSE(budget.reserve(second, 100, 20, 30));
  ASSERT_EQ(0, second);
  budget.reduce(first, 40);  // 20 bytes are now reflected in filesystem free space
  ASSERT_FALSE(budget.reserve(second, 80, 20, 30));
  ASSERT_TRUE(budget.reserve(second, 80, 20, 20));
  ASSERT_FALSE(budget.reserve(first, 80, 20, 41));
  ASSERT_EQ(40, first);
  budget.reduce(first, 0);
  budget.reduce(first, 0);
  ASSERT_TRUE(budget.reserve(second, 80, 20, 60));
  ASSERT_FALSE(budget.reserve(first, -1, 20, 1));
}
