// cred.h - bản thật của SwitchEnv trên Windows Credential Manager.
//   live : generic credential "gemini:antigravity" mà agy CLI và Antigravity 2.0 dùng chung
//   vault: "ag-switcher:<account_id>" (cùng tên với bản Tauri nên snapshot cũ dùng tiếp được)
// Chỉ đọc/ghi cục bộ, không network. Token không bao giờ rời các hàm này dưới dạng nào khác ngoài Secret.
#ifndef AGY_CRED_H
#define AGY_CRED_H
#include "switch.h"

#define CRED_LIVE_TARGET L"gemini:antigravity"
#define CRED_VAULT_PREFIX L"ag-switcher:"

typedef struct WinEnv {
    const WCHAR *live_target;  // test truyền tên khác để không đụng login thật
    const WCHAR *vault_prefix;
    const GuardRoots *roots;
} WinEnv;

// Nối win vào env. win và roots phải sống lâu hơn env.
void cred_env_init(SwitchEnv *env, WinEnv *win);
// Mã lỗi Win32 của thao tác Credential Manager thất bại gần nhất; 0 nếu chưa có.
u32 cred_last_error(void);

#endif
