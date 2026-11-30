// timeutil.h - thời gian (Unix ms, UTC), ISO-8601, và đọc giờ reset từ chữ người dùng gõ/dán.
#ifndef AGY_TIMEUTIL_H
#define AGY_TIMEUTIL_H
#include "base.h"

// Đủ cho RFC 3339 có 9 chữ số phần giây và offset (bản Tauri ghi dạng đó).
#define TIME_CAP 40

typedef struct CivilTime {
    int year, month, day, hour, minute, second;
} CivilTime;

i64 time_now_ms(void);
i64 time_from_civil_utc(const CivilTime *c);
void time_to_civil_utc(i64 ms, CivilTime *out);
// Theo múi giờ của máy. false nếu ngày giờ không hợp lệ.
bool time_from_civil_local(const CivilTime *c, i64 *out_ms);
bool time_to_civil_local(i64 ms, CivilTime *out);

// Cả chuỗi phải là một mốc ISO-8601. Không có offset thì hiểu là giờ địa phương (như JS Date).
bool time_parse_iso(const WCHAR *s, i64 *out_ms);
// "YYYY-MM-DDTHH:MM:SSZ"
void time_format_iso(i64 ms, WCHAR out[TIME_CAP]);

// Đọc mốc reset trong tương lai từ: ISO-8601, "HH:MM" (lần tới gần nhất), hoặc khoảng thời gian
// tiếng Anh/Việt ("in 2h 14m", "sau 2 giờ 14 phút"), kể cả khi nằm lẫn trong thông báo lỗi.
// false nếu không nhận ra hoặc mốc không nằm sau now_ms. Hàm thuần: chỉ dựa vào now_ms.
bool parse_reset(const WCHAR *text, i64 now_ms, i64 *out_ms);

// "2 giờ 14 phút" | "35 phút" | "3 ngày 2 giờ" | "dưới 1 phút"
void format_countdown(i64 target_ms, i64 now_ms, WCHAR *out, size_t cap);
// "HH:MM" giờ địa phương; "--:--" nếu không đổi được.
void format_clock(i64 ms, WCHAR *out, size_t cap);
// "hôm nay 15:30" | "ngày mai 15:30" | "21/11 15:30"
void format_when(i64 target_ms, i64 now_ms, WCHAR *out, size_t cap);

#endif
