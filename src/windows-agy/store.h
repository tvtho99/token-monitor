// store.h - metadata tài khoản + tài khoản đang active, lưu ở accounts.json.
// Cùng file và cùng schema với bản Tauri (%APPDATA%\dev.agyswitcher.app\accounts.json),
// nên tài khoản đã lưu dùng tiếp được. Không bao giờ chứa token.
#ifndef AGY_STORE_H
#define AGY_STORE_H
#include "base.h"
#include "timeutil.h"

// ponytail: mảng cố định, không cấp phát động. 32 tài khoản là quá đủ cho một người dùng;
// file có nhiều hơn thì từ chối mở (không cắt bớt), cần thì nâng hằng số này.
#define STORE_MAX_ACCOUNTS 32
#define ID_CAP 65 // id tối đa 64 ký tự [a-z0-9_-]
// Tên slot backup nội bộ của vault (switch.h). Không tài khoản nào được mang id này: xóa nó là xóa backup.
#define STORE_RESERVED_ID L"__backup__"
#define LABEL_CAP 128
#define EMAIL_CAP 256
#define NOTE_CAP 128

typedef enum Plan { PLAN_PRO, PLAN_ULTRA } Plan;

typedef struct Account {
    WCHAR id[ID_CAP];
    WCHAR label[LABEL_CAP];
    WCHAR email[EMAIL_CAP];
    Plan plan;
    bool ownership_confirmed;
    bool exhausted;               // manualStatus.state == "exhausted" (user tự đánh dấu)
    WCHAR reset_at[TIME_CAP];     // ISO; "" = không có
    WCHAR note[NOTE_CAP];         // ghi chú từ bản Tauri, chỉ giữ lại; bản C không có ô nhập
    WCHAR created_at[TIME_CAP];   // ISO
    WCHAR last_used_at[TIME_CAP]; // ISO; "" = chưa dùng
} Account;

typedef struct AppState {
    Account accounts[STORE_MAX_ACCOUNTS];
    int count;
    WCHAR active[ID_CAP]; // "" = login không do app quản lý, hoặc chưa login
} AppState;

typedef struct Store {
    WCHAR path[MAX_PATH];
    AppState state;
} Store;

// Không rỗng, tối đa 64 ký tự, chỉ [a-z0-9_-]. Id còn là hậu tố của tên credential nên phải chặt.
bool account_id_valid(const WCHAR *id);

// File chưa có -> state rỗng. File hỏng/không đọc được -> ERR_IO và KHÔNG ghi đè file đó.
Err store_open(Store *store, const WCHAR *path);
const Account *store_get(const Store *store, const WCHAR *id);

// Mọi hàm ghi dưới đây lưu ra đĩa nguyên tử (file tạm rồi đổi tên) TRƯỚC khi đổi state trong bộ nhớ;
// lưu lỗi thì state giữ nguyên.
Err store_add(Store *store, const Account *account);
Err store_remove(Store *store, const WCHAR *id);
// id NULL hoặc "" = bỏ active. Không ghi đĩa nếu giá trị không đổi.
Err store_set_active(Store *store, const WCHAR *id);
Err store_set_switched(Store *store, const WCHAR *id, const WCHAR *timestamp);
Err store_touch_last_used(Store *store, const WCHAR *id, const WCHAR *timestamp);
// Đổi tên gọi (cắt khoảng trắng hai đầu, không được rỗng). Không ghi đĩa nếu tên không đổi.
Err store_set_label(Store *store, const WCHAR *id, const WCHAR *label);
// reset_at NULL = không có giờ reset. Ghi chú cũ bị xóa vì trạng thái đã đổi.
Err store_set_manual(Store *store, const WCHAR *id, bool exhausted, const WCHAR *reset_at);

#endif
