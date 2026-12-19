//
// Copyright Aliaksei Levin (levlam@telegram.org), Arseny Smirnov (arseny30@gmail.com) 2014-2025
//
// Distributed under the Boost Software License, Version 1.0. (See accompanying
// file LICENSE_1_0.txt or copy at http://www.boost.org/LICENSE_1_0.txt)
//
#include "telegram-bot-api/FileStreamCore.h"
#include "telegram-bot-api/FileStreamRecovery.h"

#include "td/utils/port/IPAddress.h"
#include "td/utils/tests.h"

#include <algorithm>
#include <cstdint>

TEST(FileStream, AllowIp) {
  using telegram_bot_api::is_file_stream_ip_allowed;
  auto ipv4 = td::IPAddress::get_ipv4_address("127.0.0.3").move_as_ok();
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv4, ""));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv4, "127.0.0.3"));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv4, "127.0.0.3/32"));
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv4, "127.0.0.2/32"));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv4, "127.0.0.2/31"));
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv4, "127.0.0.0/31"));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv4, "0.0.0.0/0"));
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv4, "127.0.0.3/33"));
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv4, "127.0.0.3/-1"));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv4, " 127.0.0.3 , 192.0.2.1 "));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv4, "192.0.2.1, 127.0.0.2/31"));
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv4, "::/0"));

  auto ipv6 = td::IPAddress::get_ipv6_address("2001:db8::3").move_as_ok();
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv6, ""));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv6, "2001:db8::3"));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv6, "2001:db8::3/128"));
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv6, "2001:db8::2/128"));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv6, "2001:db8::2/127"));
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv6, "2001:db8::/127"));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv6, "::/0"));
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv6, "2001:db8::3/129"));
  ASSERT_FALSE(is_file_stream_ip_allowed(ipv6, "0.0.0.0/0"));
  ASSERT_TRUE(is_file_stream_ip_allowed(ipv6, "2001:db8::/64, 192.0.2.1"));
}

TEST(FileStream, Route) {
  auto route = telegram_bot_api::parse_file_stream_route("/stream/file/bot123:token/abc%2Ddef").move_as_ok();
  ASSERT_STREQ("123:token", route.token);
  ASSERT_STREQ("abc-def", route.file_id);
  ASSERT_FALSE(route.is_test_dc);

  route = telegram_bot_api::parse_file_stream_route("/stream/file/bot123:token/test/abc_def").move_as_ok();
  ASSERT_TRUE(route.is_test_dc);
  ASSERT_STREQ("abc_def", route.file_id);
}

TEST(FileStream, InvalidRoute) {
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_route("/bot123:token/getFile").is_error());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_route("/file/bot123:token/file/path").is_error());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_route("/stream/file/bot/file").is_error());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_route("/stream/file/bot123:token/").is_error());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_route("/stream/file/bot123:token/a/b").is_error());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_route("/stream/file/bot123:token/%ZZ").is_error());
}

TEST(FileStream, SizeHint) {
  ASSERT_EQ(-1, telegram_bot_api::parse_file_stream_size_hint("").move_as_ok());
  ASSERT_EQ(1, telegram_bot_api::parse_file_stream_size_hint("1").move_as_ok());
  ASSERT_EQ(9223372036854775807LL,
            telegram_bot_api::parse_file_stream_size_hint("9223372036854775807").move_as_ok());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_size_hint("0").is_error());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_size_hint("-1").is_error());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_size_hint("1.0").is_error());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_size_hint(" 1").is_error());
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_size_hint("9223372036854775808").is_error());
}

TEST(FileStream, NoCacheHeader) {
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_no_cache("1"));
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_no_cache("true"));
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_no_cache("True"));
  ASSERT_TRUE(telegram_bot_api::parse_file_stream_no_cache(" 1 "));
  ASSERT_FALSE(telegram_bot_api::parse_file_stream_no_cache(""));
  ASSERT_FALSE(telegram_bot_api::parse_file_stream_no_cache("0"));
  ASSERT_FALSE(telegram_bot_api::parse_file_stream_no_cache("false"));
  ASSERT_FALSE(telegram_bot_api::parse_file_stream_no_cache("yes"));
}

TEST(FileStream, LocalCopyDecision) {
  using telegram_bot_api::decide_file_stream_local_copy_action;
  using telegram_bot_api::FileStreamLocalCopyAction;
  using telegram_bot_api::FileStreamLocalCopyDecisionInput;

  // ASSERT_EQ 需要可比较且可打印的类型，枚举转成 int 断言（值本身固定，见 FileStreamCore.h）
  const auto none = static_cast<int>(FileStreamLocalCopyAction::none);
  const auto del = static_cast<int>(FileStreamLocalCopyAction::delete_local_copy);
  const auto cancel = static_cast<int>(FileStreamLocalCopyAction::cancel_download);
  const auto skip = static_cast<int>(FileStreamLocalCopyAction::skip_busy);

  const auto decide = [](bool remove_requested, bool completed_ok, bool other_stream_listeners,
                         bool download_listener_active) {
    return static_cast<int>(decide_file_stream_local_copy_action(
        FileStreamLocalCopyDecisionInput{remove_requested, completed_ok, other_stream_listeners,
                                         download_listener_active}));
  };

  // No header, untouched local copy: nothing to do once the stream completed normally.
  ASSERT_EQ(none, decide(false, true, false, false));

  // No header but the stream did not complete: stop the pending download, keep the copy because a
  // Range retry may still need it.
  ASSERT_EQ(cancel, decide(false, false, false, false));

  // The core of the no-cache contract: delete only when the stream completed AND nobody else holds
  // a reference to the local copy.
  ASSERT_EQ(del, decide(true, true, false, false));

  // An aborted no-cache stream must never delete the copy (it may be resumed).
  ASSERT_EQ(cancel, decide(true, false, false, false));
  ASSERT_EQ(none, decide(true, false, false, true));
  ASSERT_EQ(none, decide(false, false, false, true));
  ASSERT_EQ(none, decide(false, false, true, false));

  // Another stream still reads the same copy: leave it alone, without counting it as a failure.
  ASSERT_EQ(none, decide(true, true, true, false));
  // Other stream listeners take precedence over the concurrent-download case (no spurious skip).
  ASSERT_EQ(none, decide(true, true, true, true));

  // A concurrent getFile download holds the copy: the deletion must be skipped AND reported
  // (file_delete_skipped_busy), otherwise workdir usage grows with no explanation.
  ASSERT_EQ(skip, decide(true, true, false, true));
}

TEST(FileStream, ResolvesExactSize) {
  ASSERT_EQ(10, telegram_bot_api::resolve_file_stream_size(10, 10).move_as_ok());
  ASSERT_EQ(10, telegram_bot_api::resolve_file_stream_size(10, -1).move_as_ok());
  ASSERT_EQ(10, telegram_bot_api::resolve_file_stream_size(10, 0).move_as_ok());
  ASSERT_EQ(10, telegram_bot_api::resolve_file_stream_size(-1, 10).move_as_ok());
  ASSERT_EQ(10, telegram_bot_api::resolve_file_stream_size(0, 10).move_as_ok());

  auto mismatched_sizes = telegram_bot_api::resolve_file_stream_size(10, 1000);
  ASSERT_TRUE(mismatched_sizes.is_error());
  ASSERT_EQ(502, mismatched_sizes.error().code());

  for (auto sizes : {std::pair<td::int64, td::int64>{-1, -1}, {-1, 0}, {0, 0}}) {
    auto unavailable_size = telegram_bot_api::resolve_file_stream_size(sizes.first, sizes.second);
    ASSERT_TRUE(unavailable_size.is_error());
    ASSERT_EQ(502, unavailable_size.error().code());
  }
}

TEST(FileStream, CursorCompleteFile) {
  telegram_bot_api::FileStreamCursor cursor;
  cursor.total_size = 10;
  ASSERT_TRUE(cursor.update_progress(0, 3, false).is_ok());
  ASSERT_EQ(3, cursor.next_read_size(4));
  ASSERT_TRUE(cursor.commit(0, 3).is_ok());
  ASSERT_FALSE(cursor.is_complete());

  ASSERT_TRUE(cursor.update_progress(0, 10, true).is_ok());
  ASSERT_EQ(4, cursor.next_read_size(4));
  ASSERT_TRUE(cursor.commit(3, 4).is_ok());
  ASSERT_TRUE(cursor.commit(7, 3).is_ok());
  ASSERT_TRUE(cursor.is_complete());
  ASSERT_EQ(10, cursor.next_offset);
}

TEST(FileStream, CursorRejectsGapsAndDuplicates) {
  telegram_bot_api::FileStreamCursor cursor;
  cursor.total_size = 8;
  ASSERT_TRUE(cursor.update_progress(4, 4, false).is_ok());
  ASSERT_EQ(0, cursor.next_read_size(4));
  ASSERT_TRUE(cursor.update_progress(0, 4, false).is_ok());
  ASSERT_TRUE(cursor.commit(1, 4).is_error());
  ASSERT_TRUE(cursor.commit(0, 4).is_ok());
  ASSERT_TRUE(cursor.commit(0, 4).is_error());
  ASSERT_TRUE(cursor.update_progress(0, 7, true).is_ok());
  ASSERT_FALSE(cursor.is_complete());
}

TEST(FileStream, CursorChunkBoundaries) {
  for (td::int64 total_size : {0, 1, 255, 256, 257, 1025}) {
    telegram_bot_api::FileStreamCursor cursor;
    cursor.total_size = total_size;
    ASSERT_TRUE(cursor.update_progress(0, total_size, true).is_ok());
    while (!cursor.is_complete()) {
      auto size = cursor.next_read_size(256);
      ASSERT_TRUE(size > 0);
      ASSERT_TRUE(cursor.commit(cursor.next_offset, size).is_ok());
    }
    ASSERT_EQ(total_size, cursor.next_offset);
  }
}

TEST(FileStream, LocalFileRecoveryPolicy) {
  using telegram_bot_api::file_stream_fails_on_stopped_download;
  using telegram_bot_api::file_stream_waits_for_redownload;

  // TDLib claims the file is downloaded, but its local copy is unusable.
  ASSERT_TRUE(file_stream_waits_for_redownload(true, false));
  ASSERT_FALSE(file_stream_waits_for_redownload(true, true));
  ASSERT_FALSE(file_stream_waits_for_redownload(false, false));
  ASSERT_FALSE(file_stream_waits_for_redownload(false, true));

  // "Not completed and not downloading": fatal only once data has been streamed, because a cold
  // file that has not started downloading yet and a re-check of a stale local copy look the same.
  ASSERT_TRUE(file_stream_fails_on_stopped_download(false, true));
  ASSERT_FALSE(file_stream_fails_on_stopped_download(false, false));
  ASSERT_FALSE(file_stream_fails_on_stopped_download(true, false));
  ASSERT_FALSE(file_stream_fails_on_stopped_download(true, true));
}

TEST(FileStream, RedownloadRetryPolicy) {
  using telegram_bot_api::MAX_FILE_STREAM_REDOWNLOAD_REQUESTS;
  using telegram_bot_api::file_stream_can_request_redownload;
  using telegram_bot_api::file_stream_should_abort_stopped_download;

  for (int i = 0; i < MAX_FILE_STREAM_REDOWNLOAD_REQUESTS; ++i) {
    ASSERT_TRUE(file_stream_can_request_redownload(i));
  }
  ASSERT_FALSE(file_stream_can_request_redownload(MAX_FILE_STREAM_REDOWNLOAD_REQUESTS));

  // The callback that just triggered a re-download must not abort with 502 immediately.
  ASSERT_FALSE(file_stream_should_abort_stopped_download(false, true, true));
  ASSERT_TRUE(file_stream_should_abort_stopped_download(false, true, false));
  ASSERT_FALSE(file_stream_should_abort_stopped_download(false, false, false));
}

TEST(FileStream, ReassemblesExactBytes) {
  for (td::int64 total_size : {1, 255, 256, 257, 1025, 65537}) {
    td::vector<std::uint8_t> source(static_cast<std::size_t>(total_size));
    for (std::size_t i = 0; i < source.size(); i++) {
      source[i] = static_cast<std::uint8_t>((i * 131 + 17) & 0xff);
    }
    td::vector<std::uint8_t> output;
    telegram_bot_api::FileStreamCursor cursor;
    cursor.total_size = total_size;
    ASSERT_TRUE(cursor.update_progress(0, total_size, true).is_ok());
    while (!cursor.is_complete()) {
      auto offset = cursor.next_offset;
      auto size = cursor.next_read_size(256);
      output.insert(output.end(), source.begin() + offset, source.begin() + offset + size);
      ASSERT_TRUE(cursor.commit(offset, size).is_ok());
    }
    ASSERT_EQ(source.size(), output.size());
    ASSERT_TRUE(std::equal(source.begin(), source.end(), output.begin()));
  }
}
