// base.h - runtime tối thiểu dùng chung: kiểu, mã lỗi, chuỗi UTF-16 có giới hạn, bộ nhớ.
// Bản phát hành không link CRT (xem build.bat) nên mọi thứ ở đây chỉ dựa vào kernel32.
#ifndef AGY_BASE_H
#define AGY_BASE_H

// Windows 10 trở lên (DPI theo từng màn hình, GetDpiForWindow).
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef uint8_t u8;
typedef uint32_t u32;
typedef int64_t i64;

#define COUNT_OF(a) (sizeof(a) / sizeof((a)[0]))

// Lỗi của lõi. Không mã nào mang nội dung secret.
typedef enum Err {
    ERR_OK = 0,
    ERR_IO,             // đọc/ghi file, JSON hỏng
    ERR_CRED,           // Windows Credential Manager từ chối
    ERR_BAD_CREDENTIAL, // blob không đúng dạng, id không hợp lệ
    ERR_NOT_FOUND,
    ERR_BLOCKED,        // agy/Antigravity còn chạy
    ERR_VERIFY,         // đọc lại sau khi ghi không khớp
    ERR_SWITCH_FAILED,  // ghi/verify lỗi, xem rolled_back
    ERR_OWNERSHIP,      // chưa xác nhận sở hữu tài khoản
    ERR_PENDING_BACKUP, // còn backup từ lần switch lỗi trước
    ERR_DUPLICATE,
    ERR_FULL,           // quá số tài khoản tối đa
    ERR_INVALID,        // tham số sai (tên rỗng...)
    ERR_OAUTH_REQUIRED,
    ERR_METADATA_AFTER_SWITCH
} Err;

size_t w_len(const WCHAR *s);
// Chép/nối có giới hạn, luôn kết thúc bằng 0. Trả false nếu bị cắt.
bool w_copy(WCHAR *dst, size_t cap, const WCHAR *src);
bool w_cat(WCHAR *dst, size_t cap, const WCHAR *src);
// Nối số thập phân, độn 0 bên trái cho đủ min_digits.
bool w_cat_uint(WCHAR *dst, size_t cap, u32 value, int min_digits);
bool w_eq(const WCHAR *a, const WCHAR *b);
// So sánh không phân biệt hoa thường, chỉ với chữ ASCII (ký tự khác phải giống hệt).
bool w_ieq_ascii(const WCHAR *a, const WCHAR *b);
WCHAR w_lower_ascii(WCHAR c);
bool w_is_space(WCHAR c);
// Cắt khoảng trắng hai đầu, tại chỗ.
void w_trim(WCHAR *s);

// Bộ nhớ từ process heap, đã xóa về 0. NULL nếu hết bộ nhớ.
void *mem_alloc(size_t size);
void mem_free(void *p);
// Xóa bộ nhớ chứa secret (không bị trình biên dịch tối ưu bỏ).
void mem_wipe(void *p, size_t size);

bool utf8_valid(const char *s, size_t len);

#endif
