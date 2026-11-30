#include "test.h"
#include "../timeutil.h"

static i64 local_ms(int y, int mo, int d, int h, int mi, int s) {
    CivilTime c = {y, mo, d, h, mi, s};
    i64 ms = 0;
    CHECK(time_from_civil_local(&c, &ms));
    return ms;
}

static i64 utc_ms(int y, int mo, int d, int h, int mi, int s) {
    CivilTime c = {y, mo, d, h, mi, s};
    return time_from_civil_utc(&c);
}

#define MIN_MS 60000LL
#define HOUR_MS 3600000LL

// Kỳ vọng parse_reset(text, now) == expected
static void expect_reset(const WCHAR *text, i64 now, i64 expected, const char *file, int line) {
    i64 got = 0;
    bool ok = parse_reset(text, now, &got);
    g_checks++;
    if (ok && got == expected) return;
    g_failures++;
    printf("    FAIL %s:%d  parse_reset ok=%d got=%lld expected=%lld\n", file, line, (int)ok, (long long)got,
           (long long)expected);
}
#define RESET_IS(text, now, expected) expect_reset((text), (now), (expected), __FILE__, __LINE__)

static bool no_reset(const WCHAR *text, i64 now) {
    i64 got = 0;
    return !parse_reset(text, now, &got);
}

static void civil_roundtrip(void) {
    CivilTime cases[] = {
        {1970, 1, 1, 0, 0, 0}, {2026, 11, 21, 12, 34, 56}, {2028, 2, 29, 23, 59, 59}, {2000, 12, 31, 0, 0, 1}};
    for (size_t i = 0; i < COUNT_OF(cases); i++) {
        CivilTime back = {0};
        time_to_civil_utc(time_from_civil_utc(&cases[i]), &back);
        CHECK(back.year == cases[i].year && back.month == cases[i].month && back.day == cases[i].day);
        CHECK(back.hour == cases[i].hour && back.minute == cases[i].minute && back.second == cases[i].second);
    }
    CHECK(utc_ms(1970, 1, 1, 0, 0, 0) == 0);
    CHECK(utc_ms(2026, 11, 21, 0, 0, 0) == 1795219200000LL);

    // giờ địa phương đi rồi về phải ra đúng mốc
    i64 ms = local_ms(2026, 11, 11, 13, 0, 0);
    CivilTime c = {0};
    CHECK(time_to_civil_local(ms, &c));
    CHECK(c.year == 2026 && c.month == 11 && c.day == 11 && c.hour == 13 && c.minute == 0);

    i64 now = time_now_ms();
    CHECK(now > utc_ms(2025, 1, 1, 0, 0, 0) && now < utc_ms(2100, 1, 1, 0, 0, 0));
}

static void iso_format_and_parse(void) {
    WCHAR buf[TIME_CAP];
    time_format_iso(utc_ms(2026, 11, 21, 12, 34, 56), buf);
    CHECK_WSTR(buf, L"2026-11-21T12:34:56Z");
    time_format_iso(utc_ms(2026, 1, 2, 3, 4, 5) + 999, buf);   // phần ms bị bỏ
    CHECK_WSTR(buf, L"2026-01-02T03:04:05Z");

    i64 ms = 0;
    CHECK(time_parse_iso(L"2026-11-21T12:34:56Z", &ms) && ms == utc_ms(2026, 11, 21, 12, 34, 56));
    // JS toISOString
    CHECK(time_parse_iso(L"2026-11-11T04:00:00.000Z", &ms) && ms == utc_ms(2026, 11, 11, 4, 0, 0));
    // Rust Rfc3339 với nano giây
    CHECK(time_parse_iso(L"2026-11-21T12:34:56.123456789Z", &ms) && ms == utc_ms(2026, 11, 21, 12, 34, 56) + 123);
    CHECK(time_parse_iso(L"2026-11-21T19:34:56+07:00", &ms) && ms == utc_ms(2026, 11, 21, 12, 34, 56));
    CHECK(time_parse_iso(L"2026-11-21T07:34:56-05:00", &ms) && ms == utc_ms(2026, 11, 21, 12, 34, 56));
    // không offset = giờ địa phương
    CHECK(time_parse_iso(L"2026-11-11T23:40:00", &ms) && ms == local_ms(2026, 11, 11, 23, 40, 0));
}

static void iso_rejects_invalid(void) {
    i64 ms = 0;
    CHECK(!time_parse_iso(L"", &ms));
    CHECK(!time_parse_iso(L"invalid-date", &ms));
    CHECK(!time_parse_iso(L"2026-02-30T00:00:00Z", &ms));
    CHECK(!time_parse_iso(L"2026-13-01T00:00:00Z", &ms));
    CHECK(!time_parse_iso(L"2026-11-21T25:00:00Z", &ms));
    CHECK(!time_parse_iso(L"2026-11-21T12:60:00Z", &ms));
    CHECK(!time_parse_iso(L"2026-11-21T12:34:56Zjunk", &ms));
    CHECK(!time_parse_iso(L"2026-11-21", &ms));
}

// Mốc "bây giờ" giống test gốc: 2026-11-11 13:00:00 giờ địa phương.
static void reset_iso(void) {
    i64 now = utc_ms(2026, 11, 11, 6, 0, 0);
    WCHAR future[TIME_CAP];
    time_format_iso(now + 2 * HOUR_MS, future);
    RESET_IS(future, now, now + 2 * HOUR_MS);
    RESET_IS(L"2026-11-11T23:40:00+07:00", now, utc_ms(2026, 11, 11, 16, 40, 0));
    RESET_IS(L"RESOURCE_EXHAUSTED: rate limit exceeded until 2026-11-11T23:40:00Z", now,
             utc_ms(2026, 11, 11, 23, 40, 0));
    RESET_IS(L"until 2026-11-11T23:40:00.250Z.", now, utc_ms(2026, 11, 11, 23, 40, 0) + 250);
    CHECK(no_reset(L"2020-01-01T00:00:00Z", now));

    i64 local_now = local_ms(2026, 11, 11, 13, 0, 0);
    RESET_IS(L"2026-11-11T23:40:00", local_now, local_ms(2026, 11, 11, 23, 40, 0));
    RESET_IS(L"reset 2026-11-12 08:15", local_now, local_ms(2026, 11, 12, 8, 15, 0));
}

static void reset_clock(void) {
    i64 now = local_ms(2026, 11, 11, 13, 0, 0);
    RESET_IS(L"14:30", now, local_ms(2026, 11, 11, 14, 30, 0));
    RESET_IS(L"10:15", now, local_ms(2026, 11, 12, 10, 15, 0));    // đã qua hôm nay -> ngày mai
    RESET_IS(L"13:00", now, local_ms(2026, 11, 12, 13, 0, 0));     // đúng bằng bây giờ -> ngày mai
    RESET_IS(L"9:05", now, local_ms(2026, 11, 12, 9, 5, 0));
    RESET_IS(L"23:40:30", now, local_ms(2026, 11, 11, 23, 40, 30));
    RESET_IS(L"resets at 23:40", now, local_ms(2026, 11, 11, 23, 40, 0));
    RESET_IS(L"reset at 23:40", now, local_ms(2026, 11, 11, 23, 40, 0));
    RESET_IS(L"lúc 23:40", now, local_ms(2026, 11, 11, 23, 40, 0));
    RESET_IS(L"hôm nay 23:40", now, local_ms(2026, 11, 11, 23, 40, 0));
    RESET_IS(L"agy: rate limit exceeded. resets at 23:40. Please wait.", now, local_ms(2026, 11, 11, 23, 40, 0));
    // cuối tháng: ngày mai phải sang tháng sau
    i64 eom = local_ms(2026, 11, 30, 13, 0, 0);
    RESET_IS(L"10:15", eom, local_ms(2026, 12, 1, 10, 15, 0));
}

static void reset_relative_english(void) {
    i64 now = local_ms(2026, 11, 11, 13, 0, 0);
    RESET_IS(L"in 2h 14m", now, now + 2 * HOUR_MS + 14 * MIN_MS);
    RESET_IS(L"in 2 hours 14 minutes", now, now + 2 * HOUR_MS + 14 * MIN_MS);
    RESET_IS(L"after 35 minutes", now, now + 35 * MIN_MS);
    RESET_IS(L"reset in 1h", now, now + HOUR_MS);
    RESET_IS(L"resets in 45m", now, now + 45 * MIN_MS);
    RESET_IS(L"RESETS IN 45M", now, now + 45 * MIN_MS);
    RESET_IS(L"2h 14m", now, now + 2 * HOUR_MS + 14 * MIN_MS);
    RESET_IS(L"35 minutes", now, now + 35 * MIN_MS);
    RESET_IS(L"1h", now, now + HOUR_MS);
    RESET_IS(L"2 hours and 14 minutes", now, now + 2 * HOUR_MS + 14 * MIN_MS);
    RESET_IS(L"in 2 days 3 hours", now, now + 51 * HOUR_MS);
    RESET_IS(L"retry after 90 seconds", now, now + 90000);
    RESET_IS(L"Error 429: Resource has been exhausted. Please retry in 2h 14m.", now,
             now + 2 * HOUR_MS + 14 * MIN_MS);
    // dán nhiều dòng: mốc nằm ở dòng sau
    RESET_IS(L"Error 429\r\nquota exceeded\r\nresets in 3h 5m\r\n", now, now + 3 * HOUR_MS + 5 * MIN_MS);
}

static void reset_relative_vietnamese(void) {
    i64 now = local_ms(2026, 11, 11, 13, 0, 0);
    RESET_IS(L"sau 2 giờ 14 phút", now, now + 2 * HOUR_MS + 14 * MIN_MS);
    RESET_IS(L"còn 35 phút", now, now + 35 * MIN_MS);
    RESET_IS(L"sau 1 giờ", now, now + HOUR_MS);
    RESET_IS(L"sau 2 tiếng 14 phút", now, now + 2 * HOUR_MS + 14 * MIN_MS);
    RESET_IS(L"còn 1 giờ 30 phút", now, now + HOUR_MS + 30 * MIN_MS);
    RESET_IS(L"35 phút", now, now + 35 * MIN_MS);
    RESET_IS(L"2 giờ 14 phút", now, now + 2 * HOUR_MS + 14 * MIN_MS);
    RESET_IS(L"trong 3 ngày", now, now + 72 * HOUR_MS);
    RESET_IS(L"Bạn đã dùng hết hạn mức quota. Vui lòng thử lại sau 2 giờ 14 phút.", now,
             now + 2 * HOUR_MS + 14 * MIN_MS);
}

static void reset_rejects_unrecognised(void) {
    i64 now = local_ms(2026, 11, 11, 13, 0, 0);
    CHECK(no_reset(L"", now));
    CHECK(no_reset(L"   ", now));
    CHECK(no_reset(L"Error: connection refused", now));
    CHECK(no_reset(L"Tài khoản bị khóa", now));
    CHECK(no_reset(L"Error code 404", now));
    CHECK(no_reset(L"in 0m", now));
    CHECK(no_reset(L"sau 0 giờ 0 phút", now));
    CHECK(no_reset(L"reset in 0h", now));
    CHECK(no_reset(L"25:00", now));
    CHECK(no_reset(L"12:65", now));
    CHECK(no_reset(L"99:99", now));
    CHECK(no_reset(L"in 99999999999999999999 hours", now));   // số quá lớn không được tràn
    // lệch múi giờ đẩy mốc sang năm 10000: không ghi được thành ISO 4 chữ số năm
    CHECK(no_reset(L"9999-12-31T23:59:59-23:59", now));
}

static void countdown_text(void) {
    i64 now = utc_ms(2026, 11, 11, 12, 0, 0);
    WCHAR buf[40];
    format_countdown(now + 30000, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"dưới 1 phút");
    format_countdown(now, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"dưới 1 phút");
    format_countdown(now - 10 * MIN_MS, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"dưới 1 phút");
    format_countdown(now + 35 * MIN_MS, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"35 phút");
    format_countdown(now + MIN_MS, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"1 phút");
    format_countdown(now + 2 * HOUR_MS + 14 * MIN_MS, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"2 giờ 14 phút");
    format_countdown(now + HOUR_MS + 5 * MIN_MS, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"1 giờ 5 phút");
    format_countdown(now + 2 * HOUR_MS, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"2 giờ");
    format_countdown(now + 23 * HOUR_MS + 59 * MIN_MS, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"23 giờ 59 phút");
    format_countdown(now + 26 * HOUR_MS + 10 * MIN_MS, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"1 ngày 2 giờ");
    format_countdown(now + 48 * HOUR_MS, now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"2 ngày");
}

static void clock_and_when_text(void) {
    WCHAR buf[40];
    format_clock(local_ms(2026, 11, 11, 23, 40, 0), buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"23:40");
    format_clock(local_ms(2026, 11, 11, 8, 5, 0), buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"08:05");

    i64 now = local_ms(2026, 11, 11, 13, 0, 0);
    format_when(local_ms(2026, 11, 11, 15, 30, 0), now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"hôm nay 15:30");
    format_when(local_ms(2026, 11, 12, 9, 5, 0), now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"ngày mai 09:05");
    format_when(local_ms(2026, 11, 21, 15, 30, 0), now, buf, COUNT_OF(buf));
    CHECK_WSTR(buf, L"21/11 15:30");
}

void test_time(void) {
    RUN(civil_roundtrip);
    RUN(iso_format_and_parse);
    RUN(iso_rejects_invalid);
    RUN(reset_iso);
    RUN(reset_clock);
    RUN(reset_relative_english);
    RUN(reset_relative_vietnamese);
    RUN(reset_rejects_unrecognised);
    RUN(countdown_text);
    RUN(clock_and_when_text);
}
