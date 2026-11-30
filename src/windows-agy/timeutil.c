#include "timeutil.h"
#include <string.h>

#define MS_PER_MINUTE 60000LL
#define MS_PER_HOUR 3600000LL
#define MS_PER_DAY 86400000LL
// Khoảng cách giữa mốc FILETIME (1601) và mốc Unix (1970), tính bằng ms.
#define EPOCH_DIFF_MS 11644473600000LL
// Số đứng trước đơn vị thời gian lớn hơn mức này bị coi là rác (tránh tràn số).
#define MAX_UNIT_VALUE 1000000
// 9999-12-31T23:59:59.999Z
#define MAX_TIME_MS 253402300799999LL

// --- lịch (thuật toán days_from_civil / civil_from_days của Howard Hinnant) ---

static i64 days_from_civil(i64 y, int m, int d) {
    y -= m <= 2;
    i64 era = (y >= 0 ? y : y - 399) / 400;
    i64 yoe = y - era * 400;
    i64 doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    i64 doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + doe - 719468;
}

static void civil_from_days(i64 z, int *y, int *m, int *d) {
    z += 719468;
    i64 era = (z >= 0 ? z : z - 146096) / 146097;
    i64 doe = z - era * 146097;
    i64 yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    i64 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    i64 mp = (5 * doy + 2) / 153;
    *d = (int)(doy - (153 * mp + 2) / 5 + 1);
    *m = (int)(mp < 10 ? mp + 3 : mp - 9);
    *y = (int)(yoe + era * 400 + (*m <= 2));
}

static int days_in_month(int y, int m) {
    static const u8 DAYS[12] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    if (m == 2 && ((y % 4 == 0 && y % 100 != 0) || y % 400 == 0)) return 29;
    return DAYS[m - 1];
}

static bool civil_valid(const CivilTime *c) {
    return c->year >= 1601 && c->year <= 9999 && c->month >= 1 && c->month <= 12 && c->day >= 1 &&
           c->day <= days_in_month(c->year, c->month) && c->hour >= 0 && c->hour <= 23 && c->minute >= 0 &&
           c->minute <= 59 && c->second >= 0 && c->second <= 59;
}

i64 time_now_ms(void) {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    i64 ticks = ((i64)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
    return ticks / 10000 - EPOCH_DIFF_MS;
}

i64 time_from_civil_utc(const CivilTime *c) {
    return days_from_civil(c->year, c->month, c->day) * MS_PER_DAY + c->hour * MS_PER_HOUR +
           c->minute * MS_PER_MINUTE + c->second * 1000LL;
}

void time_to_civil_utc(i64 ms, CivilTime *out) {
    i64 days = ms / MS_PER_DAY;
    i64 rest = ms % MS_PER_DAY;
    if (rest < 0) {
        rest += MS_PER_DAY;
        days--;
    }
    civil_from_days(days, &out->year, &out->month, &out->day);
    out->hour = (int)(rest / MS_PER_HOUR);
    out->minute = (int)(rest / MS_PER_MINUTE % 60);
    out->second = (int)(rest / 1000 % 60);
}

static void civil_to_systemtime(const CivilTime *c, SYSTEMTIME *st) {
    memset(st, 0, sizeof(*st));
    st->wYear = (WORD)c->year;
    st->wMonth = (WORD)c->month;
    st->wDay = (WORD)c->day;
    st->wHour = (WORD)c->hour;
    st->wMinute = (WORD)c->minute;
    st->wSecond = (WORD)c->second;
}

static void systemtime_to_civil(const SYSTEMTIME *st, CivilTime *c) {
    c->year = st->wYear;
    c->month = st->wMonth;
    c->day = st->wDay;
    c->hour = st->wHour;
    c->minute = st->wMinute;
    c->second = st->wSecond;
}

bool time_from_civil_local(const CivilTime *c, i64 *out_ms) {
    if (!civil_valid(c)) return false;
    SYSTEMTIME local, utc;
    civil_to_systemtime(c, &local);
    if (!TzSpecificLocalTimeToSystemTime(NULL, &local, &utc)) return false;
    CivilTime u;
    systemtime_to_civil(&utc, &u);
    *out_ms = time_from_civil_utc(&u);
    return true;
}

bool time_to_civil_local(i64 ms, CivilTime *out) {
    CivilTime u;
    time_to_civil_utc(ms, &u);
    if (!civil_valid(&u)) return false;
    SYSTEMTIME utc, local;
    civil_to_systemtime(&u, &utc);
    if (!SystemTimeToTzSpecificLocalTime(NULL, &utc, &local)) return false;
    systemtime_to_civil(&local, out);
    return true;
}

// --- ISO-8601 ---

static bool is_digit_w(WCHAR c) {
    return c >= L'0' && c <= L'9';
}

static bool is_ascii_letter(WCHAR c) {
    return (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z');
}

// Ký tự "từ" theo nghĩa \b của regex gốc: chỉ ASCII.
static bool is_word_w(WCHAR c) {
    return is_digit_w(c) || is_ascii_letter(c) || c == L'_';
}

// Đọc đúng n chữ số tại p (dừng ở ký tự đầu tiên không phải số nên không đọc quá NUL). -1 nếu thiếu.
static int read_digits(const WCHAR *p, int n) {
    int value = 0;
    for (int i = 0; i < n; i++) {
        if (!is_digit_w(p[i])) return -1;
        value = value * 10 + (p[i] - L'0');
    }
    return value;
}

#define TZ_INVALID 100000

typedef struct IsoCand {
    int len; // số ký tự đã khớp
    CivilTime c;
    int millis;
    bool has_tz;
    int tz_minutes; // lệch so với UTC; TZ_INVALID nếu ngoài khoảng
} IsoCand;

// Múi giờ tại p: "Z" hoặc ±HH[:]MM. Trả số ký tự, 0 nếu không có.
static int scan_tz(const WCHAR *p, int *minutes) {
    if (*p == L'Z' || *p == L'z') {
        *minutes = 0;
        return 1;
    }
    if (*p != L'+' && *p != L'-') return 0;
    int hh = read_digits(p + 1, 2);
    if (hh < 0) return 0;
    int n = 3;
    if (p[n] == L':') n++;
    int mm = read_digits(p + n, 2);
    if (mm < 0) return 0;
    *minutes = (hh > 23 || mm > 59) ? TZ_INVALID : (hh * 60 + mm) * (*p == L'-' ? -1 : 1);
    return n + 2;
}

// Liệt kê các cách khớp "YYYY-MM-DD[T ]HH:MM[:SS[.fff]][Z|±HH:MM]" tại p, dài nhất trước
// (đúng thứ tự một regex tham lam sẽ thử). Trả số ứng viên, tối đa 6.
static int iso_scan(const WCHAR *p, IsoCand out[6]) {
    CivilTime c = {0};
    if ((c.year = read_digits(p, 4)) < 0 || p[4] != L'-') return 0;
    if ((c.month = read_digits(p + 5, 2)) < 0 || p[7] != L'-') return 0;
    if ((c.day = read_digits(p + 8, 2)) < 0) return 0;
    if (p[10] != L'T' && p[10] != L't' && p[10] != L' ') return 0;
    if ((c.hour = read_digits(p + 11, 2)) < 0 || p[13] != L':') return 0;
    if ((c.minute = read_digits(p + 14, 2)) < 0) return 0;

    struct {
        int len, second, millis;
    } bases[3];
    int base_count = 0;

    int second = p[16] == L':' ? read_digits(p + 17, 2) : -1;
    if (second >= 0) {
        if (p[19] == L'.' && is_digit_w(p[20])) {
            int millis = 0, taken = 0, i = 20;
            for (; is_digit_w(p[i]); i++) {
                if (taken < 3) {
                    millis = millis * 10 + (p[i] - L'0');
                    taken++;
                }
            }
            for (; taken < 3; taken++) millis *= 10;
            bases[base_count].len = i;
            bases[base_count].second = second;
            bases[base_count].millis = millis;
            base_count++;
        }
        bases[base_count].len = 19;
        bases[base_count].second = second;
        bases[base_count].millis = 0;
        base_count++;
    }
    bases[base_count].len = 16;
    bases[base_count].second = 0;
    bases[base_count].millis = 0;
    base_count++;

    int count = 0;
    for (int i = 0; i < base_count; i++) {
        IsoCand cand;
        cand.c = c;
        cand.c.second = bases[i].second;
        cand.millis = bases[i].millis;
        cand.tz_minutes = 0;
        int tz_len = scan_tz(p + bases[i].len, &cand.tz_minutes);
        if (tz_len > 0) {
            cand.len = bases[i].len + tz_len;
            cand.has_tz = true;
            out[count++] = cand;
        }
        cand.len = bases[i].len;
        cand.has_tz = false;
        cand.tz_minutes = 0;
        out[count++] = cand;
    }
    return count;
}

static bool iso_to_ms(const IsoCand *cand, i64 *out_ms) {
    if (!civil_valid(&cand->c)) return false;
    if (!cand->has_tz) {
        i64 local;
        if (!time_from_civil_local(&cand->c, &local)) return false;
        *out_ms = local + cand->millis;
        return true;
    }
    if (cand->tz_minutes == TZ_INVALID) return false;
    *out_ms = time_from_civil_utc(&cand->c) - cand->tz_minutes * MS_PER_MINUTE + cand->millis;
    return true;
}

bool time_parse_iso(const WCHAR *s, i64 *out_ms) {
    IsoCand cands[6];
    int n = iso_scan(s, cands);
    for (int i = 0; i < n; i++) {
        if (s[cands[i].len] == 0) return iso_to_ms(&cands[i], out_ms);
    }
    return false;
}

void time_format_iso(i64 ms, WCHAR out[TIME_CAP]) {
    CivilTime c;
    time_to_civil_utc(ms, &c);
    out[0] = 0;
    w_cat_uint(out, TIME_CAP, (u32)c.year, 4);
    w_cat(out, TIME_CAP, L"-");
    w_cat_uint(out, TIME_CAP, (u32)c.month, 2);
    w_cat(out, TIME_CAP, L"-");
    w_cat_uint(out, TIME_CAP, (u32)c.day, 2);
    w_cat(out, TIME_CAP, L"T");
    w_cat_uint(out, TIME_CAP, (u32)c.hour, 2);
    w_cat(out, TIME_CAP, L":");
    w_cat_uint(out, TIME_CAP, (u32)c.minute, 2);
    w_cat(out, TIME_CAP, L":");
    w_cat_uint(out, TIME_CAP, (u32)c.second, 2);
    w_cat(out, TIME_CAP, L"Z");
}

// --- đọc giờ reset (không dùng regex; cùng quy tắc với bản Tauri trước đây) ---
// Mọi hàm dưới đây nhận chuỗi ĐÃ hạ chữ thường. Chữ Việt viết dạng dựng sẵn (NFC) bằng escape.

// Nếu p bắt đầu bằng lit thì trả vị trí ngay sau, ngược lại NULL.
static const WCHAR *match_lit(const WCHAR *p, const WCHAR *lit) {
    for (; *lit; p++, lit++) {
        if (*p != *lit) return NULL;
    }
    return p;
}

// 1 = có mốc ISO hợp lệ trong tương lai; -1 = có nhưng đã qua (dừng hẳn); 0 = không có / không hợp lệ.
static int find_iso(const WCHAR *s, i64 now_ms, i64 *out_ms) {
    for (size_t i = 0; s[i]; i++) {
        if (!is_digit_w(s[i]) || (i > 0 && is_word_w(s[i - 1]))) continue;
        IsoCand cands[6];
        int n = iso_scan(s + i, cands);
        for (int k = 0; k < n; k++) {
            if (is_word_w(s[i + cands[k].len])) continue; // phải kết thúc ở ranh giới từ
            i64 ms;
            if (!iso_to_ms(&cands[k], &ms)) return 0;
            if (ms <= now_ms) return -1;
            *out_ms = ms;
            return 1;
        }
    }
    return 0;
}

// Từ khóa mở đầu một khoảng thời gian, theo đúng thứ tự ưu tiên của regex gốc.
static const WCHAR *match_keyword(const WCHAR *p, int index) {
    const WCHAR *q;
    switch (index) {
    case 0: // resets? in
        q = match_lit(p, L"reset");
        if (!q) return NULL;
        if (*q == L's') q++;
        if (!w_is_space(*q)) return NULL;
        while (w_is_space(*q)) q++;
        return match_lit(q, L"in");
    case 1: // retry in | retry after
        q = match_lit(p, L"retry");
        if (!q || !w_is_space(*q)) return NULL;
        while (w_is_space(*q)) q++;
        return match_lit(q, L"in") ? match_lit(q, L"in") : match_lit(q, L"after");
    case 2:
        return match_lit(p, L"in");
    case 3:
        return match_lit(p, L"after");
    case 4:
        return match_lit(p, L"sau");
    case 5:
        return match_lit(p, L"còn"); // còn
    default:
        return match_lit(p, L"trong");
    }
}
#define KEYWORD_COUNT 7

// Đoạn chữ ngay sau từ khóa đầu tiên, tới dấu . , ; kế tiếp. NULL nếu không có từ khóa.
static const WCHAR *find_duration_segment(const WCHAR *s, size_t *seg_len) {
    for (const WCHAR *p = s; *p; p++) {
        for (int k = 0; k < KEYWORD_COUNT; k++) {
            const WCHAR *q = match_keyword(p, k);
            if (!q || !w_is_space(*q)) continue;
            while (w_is_space(*q)) q++;
            size_t n = 0;
            while (q[n] && q[n] != L'.' && q[n] != L',' && q[n] != L';') n++;
            if (n == 0) continue;
            *seg_len = n;
            return q;
        }
    }
    return NULL;
}

typedef struct Unit {
    const WCHAR *words[5]; // tiền tố của các cách viết đầy đủ, kết thúc bằng NULL
    WCHAR letter;          // dạng một chữ cái, chỉ khớp khi không có chữ ASCII theo sau
} Unit;

static const Unit UNIT_DAY = {{L"day", L"ngày", NULL}, L'd'};
static const Unit UNIT_HOUR = {{L"hour", L"hr", L"giờ", L"tiếng", NULL}, L'h'};
static const Unit UNIT_MINUTE = {{L"min", L"phút", NULL}, L'm'};
static const Unit UNIT_SECOND = {{L"sec", L"giây", NULL}, L's'};

static bool unit_at(const WCHAR *p, const Unit *unit) {
    for (int i = 0; unit->words[i]; i++) {
        if (match_lit(p, unit->words[i])) return true;
    }
    return *p == unit->letter && !is_ascii_letter(p[1]);
}

// Số đứng ngay trước lần xuất hiện đầu tiên của đơn vị trong [s, s+len).
// -1 nếu không có; -2 nếu số quá lớn.
static i64 find_unit(const WCHAR *s, size_t len, const Unit *unit) {
    for (size_t i = 0; i < len; i++) {
        if (!is_digit_w(s[i]) || (i > 0 && is_word_w(s[i - 1]))) continue;
        i64 value = 0;
        bool too_big = false;
        size_t j = i;
        for (; j < len && is_digit_w(s[j]); j++) {
            value = value * 10 + (s[j] - L'0');
            if (value > MAX_UNIT_VALUE) {
                too_big = true;
                value = MAX_UNIT_VALUE;
            }
        }
        size_t k = j;
        while (k < len && w_is_space(s[k])) k++;
        if (k < len && unit_at(s + k, unit)) return too_big ? -2 : value;
        i = j - 1;
    }
    return -1;
}

// 1 = đoạn có đơn vị thời gian (total_ms đã tính); 0 = không có; -1 = số quá lớn.
static int parse_duration(const WCHAR *seg, size_t len, i64 *total_ms) {
    i64 days = find_unit(seg, len, &UNIT_DAY);
    i64 hours = find_unit(seg, len, &UNIT_HOUR);
    i64 minutes = find_unit(seg, len, &UNIT_MINUTE);
    i64 seconds = find_unit(seg, len, &UNIT_SECOND);
    if (days == -2 || hours == -2 || minutes == -2 || seconds == -2) return -1;
    if (days < 0 && hours < 0 && minutes < 0 && seconds < 0) return 0;
    if (days < 0) days = 0;
    if (hours < 0) hours = 0;
    if (minutes < 0) minutes = 0;
    if (seconds < 0) seconds = 0;
    *total_ms = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
    return 1;
}

// Cả chuỗi chỉ gồm các cụm "<số> <đơn vị>" (có thể nối bằng and / và / dấu phẩy).
static bool is_pure_duration(const WCHAR *s) {
    // dài trước, để lần khớp đầu tiên cũng là lần khớp dài nhất
    static const WCHAR *const UNITS[] = {
        L"minutes", L"seconds",    L"minute",     L"second",     L"hours",      L"tiếng",
        L"days",    L"hour",       L"mins",       L"secs",       L"ngày",  L"phút",
        L"giây", L"day",      L"hrs",        L"min",        L"sec",        L"giờ",
        L"hr",      L"d",          L"h",          L"m",          L"s"};
    const WCHAR *p = s;
    int groups = 0;
    for (;;) {
        while (w_is_space(*p)) p++;
        if (!*p) return groups > 0;
        if (!is_digit_w(*p)) return false;
        while (is_digit_w(*p)) p++;
        while (w_is_space(*p)) p++;
        const WCHAR *after = NULL;
        for (size_t i = 0; i < COUNT_OF(UNITS) && !after; i++) after = match_lit(p, UNITS[i]);
        if (!after) return false;
        p = after;
        while (w_is_space(*p)) p++;
        if ((after = match_lit(p, L"and")) != NULL || (after = match_lit(p, L"và")) != NULL) {
            p = after;
        } else if (*p == L',') {
            p++;
        }
        groups++;
    }
}

// Giờ đồng hồ "H:MM" / "HH:MM[:SS]" đầu tiên đứng ở ranh giới từ.
static bool find_clock(const WCHAR *s, int *hour, int *minute, int *second) {
    for (size_t i = 0; s[i]; i++) {
        if (!is_digit_w(s[i]) || (i > 0 && is_word_w(s[i - 1]))) continue;
        const WCHAR *p = s + i;
        // độ dài phần giờ, theo thứ tự regex gốc thử: [01]\d, \d, 2[0-3]
        int lens[3];
        int n = 0;
        if ((p[0] == L'0' || p[0] == L'1') && is_digit_w(p[1])) lens[n++] = 2;
        lens[n++] = 1;
        if (p[0] == L'2' && p[1] >= L'0' && p[1] <= L'3') lens[n++] = 2;
        for (int k = 0; k < n; k++) {
            const WCHAR *q = p + lens[k];
            if (q[0] != L':' || q[1] < L'0' || q[1] > L'5' || !is_digit_w(q[2])) continue;
            *hour = read_digits(p, lens[k]);
            *minute = read_digits(q + 1, 2);
            if (q[3] == L':' && q[4] >= L'0' && q[4] <= L'5' && is_digit_w(q[5]) && !is_word_w(q[6])) {
                *second = read_digits(q + 4, 2);
                return true;
            }
            if (!is_word_w(q[3])) {
                *second = 0;
                return true;
            }
        }
    }
    return false;
}

// Lần tới gần nhất đồng hồ địa phương chỉ hour:minute:second, tính từ now_ms.
static bool next_clock_time(int hour, int minute, int second, i64 now_ms, i64 *out_ms) {
    CivilTime c;
    if (!time_to_civil_local(now_ms, &c)) return false;
    c.hour = hour;
    c.minute = minute;
    c.second = second;
    i64 candidate;
    if (!time_from_civil_local(&c, &candidate)) return false;
    if (candidate <= now_ms) {
        civil_from_days(days_from_civil(c.year, c.month, c.day) + 1, &c.year, &c.month, &c.day);
        if (!time_from_civil_local(&c, &candidate)) return false;
    }
    if (candidate <= now_ms) return false;
    *out_ms = candidate;
    return true;
}

static bool parse_reset_lower(const WCHAR *s, i64 now_ms, i64 *out_ms) {
    int iso = find_iso(s, now_ms, out_ms);
    if (iso != 0) return iso > 0;

    size_t seg_len = 0;
    const WCHAR *seg = find_duration_segment(s, &seg_len);
    if (!seg && is_pure_duration(s)) {
        seg = s;
        seg_len = w_len(s);
    }
    if (seg) {
        i64 total_ms = 0;
        int found = parse_duration(seg, seg_len, &total_ms);
        if (found < 0) return false;
        if (found > 0) {
            if (total_ms <= 0) return false;
            *out_ms = now_ms + total_ms;
            return true;
        }
    }

    int hour, minute, second;
    if (!find_clock(s, &hour, &minute, &second)) return false;
    return next_clock_time(hour, minute, second, now_ms, out_ms);
}

bool parse_reset(const WCHAR *text, i64 now_ms, i64 *out_ms) {
    size_t len = w_len(text);
    if (len == 0 || len > 100000) return false;
    WCHAR *lower = mem_alloc((len + 1) * sizeof(WCHAR));
    if (!lower) return false;
    // Hạ chữ thường cả chữ Việt; ánh xạ này giữ nguyên độ dài chuỗi.
    if (LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, text, (int)len, lower, (int)len, NULL, NULL, 0) !=
        (int)len) {
        memcpy(lower, text, len * sizeof(WCHAR));
    }
    lower[len] = 0;
    bool ok = parse_reset_lower(lower, now_ms, out_ms);
    mem_free(lower);
    // Mốc phải ghi được thành ISO với năm 4 chữ số (một offset âm có thể đẩy năm 9999 sang 10000).
    return ok && *out_ms <= MAX_TIME_MS;
}

// --- hiển thị ---

void format_countdown(i64 target_ms, i64 now_ms, WCHAR *out, size_t cap) {
    if (cap == 0) return;
    out[0] = 0;
    i64 diff = target_ms - now_ms;
    if (diff < MS_PER_MINUTE) {
        w_copy(out, cap, L"dưới 1 phút");
        return;
    }
    i64 total_minutes = diff / MS_PER_MINUTE;
    i64 hours = total_minutes / 60;
    u32 minutes = (u32)(total_minutes % 60);
    if (hours >= 24) {
        i64 days = hours / 24;
        w_cat_uint(out, cap, days > 99999 ? 99999u : (u32)days, 1);
        w_cat(out, cap, L" ngày");
        if (hours % 24) {
            w_cat(out, cap, L" ");
            w_cat_uint(out, cap, (u32)(hours % 24), 1);
            w_cat(out, cap, L" giờ");
        }
        return;
    }
    if (hours > 0) {
        w_cat_uint(out, cap, (u32)hours, 1);
        w_cat(out, cap, L" giờ");
        if (minutes == 0) return;
        w_cat(out, cap, L" ");
    }
    w_cat_uint(out, cap, minutes, 1);
    w_cat(out, cap, L" phút");
}

static void cat_clock(const CivilTime *c, WCHAR *out, size_t cap) {
    w_cat_uint(out, cap, (u32)c->hour, 2);
    w_cat(out, cap, L":");
    w_cat_uint(out, cap, (u32)c->minute, 2);
}

void format_clock(i64 ms, WCHAR *out, size_t cap) {
    if (cap == 0) return;
    out[0] = 0;
    CivilTime c;
    if (!time_to_civil_local(ms, &c)) {
        w_copy(out, cap, L"--:--");
        return;
    }
    cat_clock(&c, out, cap);
}

void format_when(i64 target_ms, i64 now_ms, WCHAR *out, size_t cap) {
    if (cap == 0) return;
    out[0] = 0;
    CivilTime target, now;
    if (!time_to_civil_local(target_ms, &target) || !time_to_civil_local(now_ms, &now)) {
        w_copy(out, cap, L"--:--");
        return;
    }
    i64 day_diff = days_from_civil(target.year, target.month, target.day) - days_from_civil(now.year, now.month, now.day);
    if (day_diff == 0) {
        w_cat(out, cap, L"hôm nay ");
    } else if (day_diff == 1) {
        w_cat(out, cap, L"ngày mai ");
    } else {
        w_cat_uint(out, cap, (u32)target.day, 2);
        w_cat(out, cap, L"/");
        w_cat_uint(out, cap, (u32)target.month, 2);
        w_cat(out, cap, L" ");
    }
    cat_clock(&target, out, cap);
}
