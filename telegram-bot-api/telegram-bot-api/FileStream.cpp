//
// Copyright Aliaksei Levin (levlam@telegram.org), Arseny Smirnov (arseny30@gmail.com) 2014-2025
//
// Distributed under the Boost Software License, Version 1.0. (See accompanying
// file LICENSE_1_0.txt or copy at http://www.boost.org/LICENSE_1_0.txt)
//
#include "telegram-bot-api/FileStream.h"

#include "telegram-bot-api/Client.h"
#include "telegram-bot-api/ClientManager.h"
#include "telegram-bot-api/FileStreamRecovery.h"
#include "telegram-bot-api/Query.h"
#include "telegram-bot-api/WorkdirCleanupManager.h"

#include "td/net/HttpHeaderCreator.h"

#include "td/utils/JsonBuilder.h"
#include "td/utils/logging.h"
#include "td/utils/Promise.h"
#include "td/utils/SliceBuilder.h"

#include <atomic>

namespace telegram_bot_api {
namespace {

std::atomic<td::int64> next_file_stream_id{1};

}  // namespace

FileStreamConnection::FileStreamConnection(td::ActorOwn<td::HttpInboundConnection> connection,
                                           td::ActorId<ClientManager> client_manager,
                                           td::ActorId<WorkdirCleanupManager> cleanup_manager, FileStreamRoute route,
                                           FileStreamConfig config, td::IPAddress peer_address)
    : stream_id_(next_file_stream_id.fetch_add(1, std::memory_order_relaxed))
    , connection_(std::move(connection))
    , client_manager_(client_manager)
    , cleanup_manager_(cleanup_manager)
    , route_(std::move(route))
    , config_(config)
    , peer_address_(std::move(peer_address)) {
}

void FileStreamConnection::start_up() {
  set_timeout_in(config_.first_byte_timeout);
  send_closure(client_manager_, &ClientManager::send_file_stream, actor_id(this), stream_id_, std::move(route_.token),
               route_.is_test_dc, std::move(route_.file_id), route_.expected_size, peer_address_.get_ip_str().str());
}

void FileStreamConnection::set_client(td::ActorId<Client> client) {
  client_ = client;
}

void FileStreamConnection::on_file_ready(td::int32 file_id, td::int64 total_size, td::string local_path,
                                         td::int64 download_offset, td::int64 downloaded_prefix_size,
                                         bool is_completed, bool is_downloading_active) {
  if (finished_) {
    return;
  }
  if (file_id <= 0 || total_size < 0) {
    return fail(500, "Invalid file metadata received from TDLib");
  }
  file_id_ = file_id;
  if (!local_path.empty() && local_path_ != local_path) {
    if (!local_path_.empty() && !cleanup_manager_.empty()) {
      send_closure(cleanup_manager_, &WorkdirCleanupManager::release_file, local_path_);
    }
    local_path_ = std::move(local_path);
    if (!cleanup_manager_.empty()) {
      send_closure(cleanup_manager_, &WorkdirCleanupManager::retain_file, local_path_);
    }
  }
  if (static_cast<td::uint64>(total_size) > static_cast<td::uint64>(std::numeric_limits<std::size_t>::max())) {
    return fail(413, "File is too large for this build");
  }
  // G16-08: enforce a streaming single-file size cap unconditionally (including --local mode,
  // where the regular MAX_DOWNLOAD_FILE_SIZE check is skipped). Prevents --local from driving
  // repeated multi-GB downloads through the streaming endpoint.
  if (config_.max_size > 0 && total_size > config_.max_size) {
    return fail(413, "File is too large for the streaming endpoint");
  }
  // G16-02: the first-byte timeout was started when the request arrived, which also covered
  // TDLib initialization and remote-file resolution. Now that the download is confirmed started,
  // restart the first-byte clock so a cold/remote file whose resolution exceeds the timeout is
  // not aborted before the first chunk is produced.
  set_timeout_in(config_.first_byte_timeout);
  cursor_.total_size = total_size;
  auto status = cursor_.update_progress(download_offset, downloaded_prefix_size, is_completed);
  if (status.is_error()) {
    return fail(502, status.public_message());
  }
  download_completed_ = is_completed;
  (void)is_downloading_active;
  if (download_completed_ && cursor_.contiguous_end < cursor_.total_size) {
    return fail(502, "Telegram download completed with an incomplete file");
  }
  // G17-02: the response headers are written together with the first chunk (see on_file_data)
  // instead of here. As long as no part of the response exists, the request can still be answered
  // with a JSON error carrying a real HTTP status, which allows the caller to classify (and retry)
  // the failure instead of observing a connection that died without sending anything.
  try_read();
}

void FileStreamConnection::on_file_progress(td::int64 reported_total_size, td::string local_path,
                                            td::int64 download_offset, td::int64 downloaded_prefix_size,
                                            bool is_completed, bool is_downloading_active) {
  if (finished_ || cursor_.total_size < 0) {
    return;
  }
  if (reported_total_size > 0 && reported_total_size != cursor_.total_size) {
    return abort(td::Status::Error(502, "File size metadata changed during download"));
  }
  if (!local_path.empty() && local_path_ != local_path) {
    local_file_.close();
    if (!local_path_.empty() && !cleanup_manager_.empty()) {
      send_closure(cleanup_manager_, &WorkdirCleanupManager::release_file, local_path_);
    }
    local_path_ = std::move(local_path);
    if (!cleanup_manager_.empty()) {
      send_closure(cleanup_manager_, &WorkdirCleanupManager::retain_file, local_path_);
    }
  }
  bool redownload_requested_now = false;
  if (download_completed_ && !is_completed) {
    // G17-01: TDLib revoked the completion it had reported before, because its local copy is gone
    // (workdir cleanup, workdir change, ...). The prefix reported earlier describes a file that no
    // longer exists, so it must not be used to serve bytes. TDLib re-validates the local location
    // while (re)starting a download, hence wait for that download instead of failing the request.
    LOG(WARNING) << "TDLib revoked the completed state of file " << file_id_ << " at offset " << cursor_.next_offset
                 << "; waiting for it to be downloaded again";
    drop_stale_download_state();
    redownload_requested_now = request_file_redownload();
  }
  auto status = cursor_.update_progress(download_offset, downloaded_prefix_size, is_completed);
  if (status.is_error()) {
    return abort(std::move(status));
  }
  download_completed_ = download_completed_ || is_completed;
  if (!is_downloading_active && file_stream_should_abort_stopped_download(
          download_completed_, first_byte_sent_, redownload_requested_now)) {
    // G17-01: never treat "not completed and not downloading" as fatal before the first byte is
    // sent. A cold file whose download has not started yet, and the re-check of a stale local
    // location, both look exactly like this; the download errors are reported through
    // on_file_error and the stream-level first-byte timeout remains the final safety net.
    return abort(td::Status::Error(502, "Telegram file download stopped before completion"));
  }
  if (download_completed_ && cursor_.contiguous_end < cursor_.total_size) {
    return abort(td::Status::Error(502, "Telegram download completed with an incomplete file"));
  }
  try_read();
}

void FileStreamConnection::drop_stale_download_state() {
  download_completed_ = false;
  local_file_.close();
  // 无条件把「连续可用前缀」收缩到已发送位置：
  // 之前只在 next_offset == 0 时归零，但流已经发出部分字节（next_offset > 0）时，
  // contiguous_end 会保留旧的 total_size，try_read() 便会继续从已失效的本地文件读，
  // 把空/错内容当成正文送出。收缩到 next_offset 后，后续读取会等待重新下载覆盖。
  cursor_.contiguous_end = cursor_.next_offset;
  // Give TDLib a fresh window to restore the file; if it never becomes available the stream-level
  // first-byte timeout ends the request with a 504 instead of leaving it hanging forever.
  set_timeout_in(config_.first_byte_timeout);
}

bool FileStreamConnection::request_file_redownload() {
  if (file_id_ <= 0 || client_.empty() || !file_stream_can_request_redownload(redownload_requests_)) {
    return false;
  }
  ++redownload_requests_;
  send_closure(client_, &Client::request_file_redownload, file_id_, cursor_.total_size);
  return true;
}

void FileStreamConnection::try_read() {
  if (finished_ || read_in_flight_ || write_in_flight_ || cursor_.total_size < 0) {
    return;
  }
  if (cursor_.is_complete()) {
    return finish();
  }
  auto effective_chunk_size = td::min(config_.chunk_size, config_.write_high_watermark);
  auto count = cursor_.next_read_size(effective_chunk_size);
  if (count == 0) {
    return;
  }
  if (count < 0) {
    return abort(td::Status::Error(500, "Invalid stream read size"));
  }
  if (local_path_.empty()) {
    return;
  }
  if (local_file_.empty()) {
    auto file = td::FileFd::open(local_path_, td::FileFd::Read);
    if (file.is_error()) {
      if (!download_completed_) {
        // The download is still running: the file appears as soon as TDLib starts writing it.
        return;
      }
      if (!file_stream_waits_for_redownload(download_completed_, first_byte_sent_)) {
        return abort(td::Status::Error(500, PSTRING() << "Failed to open TDLib local file: "
                                                      << file.error().public_message()));
      }
      // G17-01: TDLib reported this file as downloaded, but its local copy cannot be opened. Such
      // a stale "downloaded" state appears whenever the workdir copy was removed behind TDLib's
      // back (cleanup, workdir change, ...); TDLib only notices while (re)starting a download, so
      // the previous behaviour made the first request of every cold file fail with a 500 while the
      // very next one succeeded. Forget the stale state, ask TDLib for the file again and keep
      // this response open for it.
      LOG(WARNING) << "TDLib local file is missing for file " << file_id_ << " although it was reported as downloaded; "
                   << "waiting for it to be downloaded again: " << file.error();
      drop_stale_download_state();
      if (!request_file_redownload()) {
        // 重试请求已耗尽/客户端不可用：不能静默等待首字节超时，否则下游长期挂起
        return abort(td::Status::Error(502, "Failed to request TDLib redownload for missing local file"));
      }
      return;
    }
    local_file_ = file.move_as_ok();
  }

  read_in_flight_ = true;
  td::BufferSlice data(static_cast<std::size_t>(count));
  // G16-04: this pread is a synchronous, blocking read executed on the FileStreamConnection actor,
  // which inherits the slow-incoming HTTP scheduler thread. On a slow/contended disk this blocks
  // that shared scheduler thread and can stall unrelated slow HTTP connections.
  // Mitigation in place: --file-stream-chunk-size is validated to 16 KiB..1 MiB (default 256 KiB,
  // see telegram-bot-api.cpp), so each blocking read is bounded to at most 1 MiB.
  // Still open: migrate the streaming actor and its disk reads to a dedicated scheduler (the fork
  // already has that pattern, e.g. SharedData::get_file_gc_scheduler_id()) or issue async reads.
  // That change touches actor lifetime and cross-thread hand-off, so it needs a Linux build plus a
  // live streaming run to verify; it is deliberately not attempted blind.
  auto read_size = local_file_.pread(data.as_mutable_slice(), cursor_.next_offset);
  if (read_size.is_error()) {
    read_in_flight_ = false;
    return abort(td::Status::Error(500, PSTRING() << "Failed to read TDLib local file: "
                                                   << read_size.error().public_message()));
  }
  if (read_size.ok() != static_cast<std::size_t>(count)) {
    read_in_flight_ = false;
    if (!download_completed_) {
      local_file_.close();
      return;
    }
    return abort(td::Status::Error(500, "TDLib local file returned an incomplete part"));
  }
  on_file_data(cursor_.next_offset, std::move(data));
}

void FileStreamConnection::on_file_data(td::int64 offset, td::Result<td::BufferSlice> result) {
  read_in_flight_ = false;
  if (finished_) {
    return;
  }
  if (result.is_error()) {
    return abort(td::Status::Error(502, result.error().public_message()));
  }
  auto data = result.move_as_ok();
  auto expected_size = cursor_.next_read_size(td::min(config_.chunk_size, config_.write_high_watermark));
  if (static_cast<td::int64>(data.size()) != expected_size || data.empty()) {
    return abort(td::Status::Error(500, "TDLib local file returned an incomplete part"));
  }
  write_in_flight_ = true;
  pending_write_offset_ = offset;
  pending_write_size_ = data.size();
  // G17-02: the response headers are written here, right before the first chunk, so that headers
  // and body are still flushed in order by the connection while a request that never produces a
  // byte can be answered with a JSON error instead of a truncated 200 response.
  if (!send_headers()) {
    return;
  }
  auto promise = td::PromiseCreator::lambda(
      [actor_id = actor_id(this)](td::Result<td::Unit> result) mutable {
        send_closure(actor_id, &FileStreamConnection::on_chunk_flushed, std::move(result));
      });
  send_closure(connection_, &td::HttpInboundConnection::write_next_with_promise, std::move(data), std::move(promise));
}

void FileStreamConnection::on_chunk_flushed(td::Result<td::Unit> result) {
  write_in_flight_ = false;
  if (finished_) {
    return;
  }
  if (result.is_error()) {
    return abort(result.move_as_error());
  }
  auto status = cursor_.commit(pending_write_offset_, pending_write_size_);
  pending_write_offset_ = -1;
  pending_write_size_ = 0;
  if (status.is_error()) {
    return abort(std::move(status));
  }
  first_byte_sent_ = true;
  // G16-01: the connection-layer idle timeout (default 500s) is a total connection lifetime cap
  // and is not refreshed during a streaming transfer. Refresh it on every successfully flushed
  // chunk so a stream longer than the default is not truncated mid-transfer. The stream-level
  // idle timeout below remains the real progress timeout.
  if (!connection_.empty()) {
    send_closure(connection_, &td::HttpInboundConnection::touch_activity);
  }
  set_timeout_in(config_.idle_timeout);
  try_read();
}

void FileStreamConnection::on_headers_flushed(td::Result<td::Unit> result) {
  if (finished_) {
    return;
  }
  if (result.is_error()) {
    // The client disconnected before the response headers were flushed. Nothing has been sent,
    // so abort (and thereby cancel the TDLib download) instead of leaving a zombie stream.
    return abort(result.move_as_error());
  }
  // Headers reached the socket; normal streaming continues from try_read().
}

bool FileStreamConnection::send_headers() {
  if (headers_sent_) {
    return true;
  }
  td::HttpHeaderCreator hc;
  hc.init_status_line(200);
  hc.set_keep_alive();
  hc.set_content_type("application/octet-stream");
  hc.set_content_size(static_cast<std::size_t>(cursor_.total_size));
  hc.add_header("Content-Disposition", "attachment");
  hc.add_header("Cache-Control", "private");
  auto header = hc.finish();
  if (header.is_error()) {
    fail(500, "Failed to create streaming response headers");
    return false;
  }
  headers_sent_ = true;
  // G16-03: write the response headers with a promise so that a client disconnect before the
  // headers reach the socket is surfaced to this actor. Without this, the response headers are
  // queued but a dropped client produces no callback while TDLib has already started the whole
  // file download, leaving a zombie stream consuming bandwidth and a slot.
  auto promise = td::PromiseCreator::lambda(
      [actor_id = actor_id(this)](td::Result<td::Unit> result) mutable {
        send_closure(actor_id, &FileStreamConnection::on_headers_flushed, std::move(result));
      });
  send_closure(connection_, &td::HttpInboundConnection::write_next_with_promise, td::BufferSlice(header.ok()),
               std::move(promise));
  return true;
}

void FileStreamConnection::finish() {
  if (finished_) {
    return;
  }
  if (!cursor_.is_complete() || read_in_flight_ || write_in_flight_) {
    return abort(td::Status::Error(500, "Attempted to finish an incomplete stream"));
  }
  // A zero-length file produces no chunk at all, so make sure a response is sent for it as well.
  if (!send_headers()) {
    return;
  }
  finished_ = true;
  completed_ok_ = true;
  cancel_timeout();
  if (!connection_.empty()) {
    send_closure(std::move(connection_), &td::HttpInboundConnection::write_ok);
  }
  stop();
}

void FileStreamConnection::on_file_error(td::Status error) {
  if (finished_) {
    return;
  }
  auto code = error.code();
  if (code < 400 || code > 599) {
    code = 502;
  }
  if (!headers_sent_) {
    fail(code, error.public_message());
  } else {
    abort(std::move(error));
  }
}

void FileStreamConnection::fail(int http_status_code, td::CSlice message) {
  if (finished_) {
    return;
  }
  if (headers_sent_) {
    return abort(td::Status::Error(http_status_code, message));
  }
  auto content = td::json_encode<td::BufferSlice>(JsonQueryError(http_status_code, message));
  td::HttpHeaderCreator hc;
  hc.init_status_line(http_status_code);
  hc.set_content_type("application/json");
  hc.set_content_size(content.size());
  auto header = hc.finish();
  finished_ = true;
  cancel_timeout();
  if (header.is_error()) {
    send_closure(std::move(connection_), &td::HttpInboundConnection::write_error, header.move_as_error());
  } else {
    send_closure(connection_, &td::HttpInboundConnection::write_next_noflush, td::BufferSlice(header.ok()));
    send_closure(connection_, &td::HttpInboundConnection::write_next_noflush, std::move(content));
    send_closure(std::move(connection_), &td::HttpInboundConnection::write_ok);
  }
  stop();
}

void FileStreamConnection::abort(td::Status error) {
  if (finished_) {
    return;
  }
  auto code = error.code();
  if (code < 400 || code > 599) {
    code = 502;
  }
  LOG(WARNING) << "Abort file stream at offset " << cursor_.next_offset << " of " << cursor_.total_size << ": "
               << error;
  if (!headers_sent_) {
    // G17-02: nothing of the response exists yet, so the request can still be answered with a JSON
    // error carrying a real HTTP status. Dropping the connection instead would make the caller see
    // a socket abort without any status — which is how the 2026-09-17 cold-file incident reached
    // nginx ("upstream prematurely closed connection while reading response header") — leaving it
    // unable to classify or recover from the failure.
    return fail(code, error.public_message());
  }
  finished_ = true;
  cancel_timeout();
  if (!connection_.empty()) {
    send_closure(std::move(connection_), &td::HttpInboundConnection::write_error, std::move(error));
  }
  stop();
}

void FileStreamConnection::timeout_expired() {
  auto first_byte_timeout = !first_byte_sent_;
  // Record the timeout for the /getStats counters before the stream is torn down.
  if (!client_manager_.empty()) {
    send_closure(client_manager_, &ClientManager::on_file_stream_timeout, first_byte_timeout);
  }
  auto message = first_byte_timeout ? td::Slice("File stream first byte timeout") : td::Slice("File stream stalled");
  on_file_error(td::Status::Error(504, message));
}

void FileStreamConnection::tear_down() {
  local_file_.close();
  if (!local_path_.empty() && !cleanup_manager_.empty()) {
    send_closure(cleanup_manager_, &WorkdirCleanupManager::release_file, local_path_);
  }
  send_closure(client_manager_, &ClientManager::release_file_stream, stream_id_);
  if (!client_.empty()) {
    // 两个标志都传下去，由 decide_file_stream_local_copy_action() 决定「删除 / 仅取消下载 /
    // 因并发 getFile 占用而跳过（记数）」——把「no_cache 且已完成」压成一个布尔在这层判断，
    // 会丢掉「未完成时仍要取消下载」这条路径，也会让「并发占用导致的跳过」变成不可见的分支。
    send_closure(client_, &Client::remove_file_stream, stream_id_, file_id_, route_.no_cache, completed_ok_);
  }
  connection_.release();
}

}  // namespace telegram_bot_api
