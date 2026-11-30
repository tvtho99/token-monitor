#include "test.h"
#include "../store.h"

// AppState lớn (mảng cố định) nên để static thay vì trên stack.
static Store g_store;
static Store g_reopened;

static void join(WCHAR *out, const WCHAR *dir, const WCHAR *name) {
    w_copy(out, MAX_PATH, dir);
    w_cat(out, MAX_PATH, L"\\");
    w_cat(out, MAX_PATH, name);
}

static Account dummy(const WCHAR *id, const WCHAR *email) {
    Account a;
    memset(&a, 0, sizeof(a));
    w_copy(a.id, ID_CAP, id);
    w_copy(a.label, LABEL_CAP, L"Account ");
    w_cat(a.label, LABEL_CAP, id);
    w_copy(a.email, EMAIL_CAP, email);
    a.plan = PLAN_PRO;
    a.ownership_confirmed = true;
    w_copy(a.created_at, TIME_CAP, L"2026-11-11T00:00:00Z");
    return a;
}

static bool file_exists(const WCHAR *path) {
    return GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES;
}

static void id_validation(void) {
    CHECK(account_id_valid(L"test_123-abc"));
    CHECK(account_id_valid(L"__backup__"));
    CHECK(account_id_valid(L"3f2b8c1e-9a4d-4e6f-8b7a-0c1d2e3f4a5b"));
    CHECK(!account_id_valid(L""));
    CHECK(!account_id_valid(L"bad id"));
    CHECK(!account_id_valid(L"test:123"));
    CHECK(!account_id_valid(L"user@domain"));
    CHECK(!account_id_valid(L"test/acc"));
    CHECK(!account_id_valid(L"test.id"));
    CHECK(!account_id_valid(L"tést"));
    CHECK(!account_id_valid(L"UPPERCASE"));
    WCHAR id64[66];
    for (int i = 0; i < 65; i++) id64[i] = L'a';
    id64[64] = 0;
    CHECK(account_id_valid(id64));
    id64[64] = L'a';
    id64[65] = 0;
    CHECK(!account_id_valid(id64));
}

static void roundtrip(void) {
    WCHAR dir[MAX_PATH], sub[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(sub, dir, L"sub_dir"); // thư mục cha chưa có: store phải tự tạo
    join(path, sub, L"store.json");

    CHECK(store_open(&g_store, path) == ERR_OK);
    CHECK(g_store.state.count == 0);
    CHECK(g_store.state.active[0] == 0);

    Account a = dummy(L"acc1", L"user1@example.com");
    CHECK(store_add(&g_store, &a) == ERR_OK);
    CHECK(store_set_active(&g_store, L"acc1") == ERR_OK);
    CHECK(store_touch_last_used(&g_store, L"acc1", L"2026-11-11T01:00:00Z") == ERR_OK);
    CHECK(store_set_manual(&g_store, L"acc1", true, L"2026-11-11T04:00:00Z") == ERR_OK);

    CHECK(store_open(&g_reopened, path) == ERR_OK);
    CHECK(g_reopened.state.count == 1);
    CHECK_WSTR(g_reopened.state.active, L"acc1");
    const Account *found = store_get(&g_reopened, L"acc1");
    CHECK(found != NULL);
    if (found) {
        CHECK_WSTR(found->label, L"Account acc1");
        CHECK_WSTR(found->email, L"user1@example.com");
        CHECK(found->plan == PLAN_PRO);
        CHECK(found->ownership_confirmed);
        CHECK(found->exhausted);
        CHECK_WSTR(found->reset_at, L"2026-11-11T04:00:00Z");
        CHECK_WSTR(found->created_at, L"2026-11-11T00:00:00Z");
        CHECK_WSTR(found->last_used_at, L"2026-11-11T01:00:00Z");
    }
    test_rmdir(dir);
}

static void missing_file_is_empty_state(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"missing.json");
    CHECK(store_open(&g_store, path) == ERR_OK);
    CHECK(g_store.state.count == 0);
    CHECK(g_store.state.active[0] == 0);
    CHECK(!file_exists(path)); // mở không được tự tạo file
    test_rmdir(dir);
}

static void corrupt_file_not_overwritten(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"corrupt.json");
    const char *bad = "{\"accounts\": [not-valid-json]}";
    test_write_file(path, bad);

    CHECK(store_open(&g_store, path) == ERR_IO);
    char after[256];
    CHECK(test_read_file(path, after, sizeof(after)) == (int)strlen(bad));
    CHECK(strcmp(after, bad) == 0);
    test_rmdir(dir);
}

static void wrong_schema_is_rejected(void) {
    static const char *const CASES[] = {
        "{}",
        "[]",
        "{\"accounts\": {}}",
        "{\"accounts\": [1]}",
        // plan lạ
        "{\"accounts\": [{\"id\":\"a\",\"label\":\"L\",\"email\":\"e@x.com\",\"plan\":\"free\","
        "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"ok\"},\"createdAt\":\"2026-11-11T00:00:00Z\"}]}",
        // id có ký tự không hợp lệ
        "{\"accounts\": [{\"id\":\"BAD ID\",\"label\":\"L\",\"email\":\"e@x.com\",\"plan\":\"pro\","
        "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"ok\"},\"createdAt\":\"2026-11-11T00:00:00Z\"}]}",
        // thiếu ownershipConfirmed
        "{\"accounts\": [{\"id\":\"a\",\"label\":\"L\",\"email\":\"e@x.com\",\"plan\":\"pro\","
        "\"manualStatus\":{\"state\":\"ok\"},\"createdAt\":\"2026-11-11T00:00:00Z\"}]}",
        // thiếu manualStatus
        "{\"accounts\": [{\"id\":\"a\",\"label\":\"L\",\"email\":\"e@x.com\",\"plan\":\"pro\","
        "\"ownershipConfirmed\":true,\"createdAt\":\"2026-11-11T00:00:00Z\"}]}",
        // state lạ
        "{\"accounts\": [{\"id\":\"a\",\"label\":\"L\",\"email\":\"e@x.com\",\"plan\":\"pro\","
        "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"weird\"},\"createdAt\":\"2026-11-11T00:00:00Z\"}]}",
        // active sai kiểu
        "{\"accounts\": [], \"active\": 5}",
    };
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    for (size_t i = 0; i < COUNT_OF(CASES); i++) {
        test_write_file(path, CASES[i]);
        CHECK(store_open(&g_store, path) == ERR_IO);
    }
    test_rmdir(dir);
}

static void too_many_accounts_is_rejected_not_truncated(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    static char text[32768];
    int n = snprintf(text, sizeof(text), "{\"accounts\": [");
    for (int i = 0; i < STORE_MAX_ACCOUNTS + 1; i++) {
        n += snprintf(text + n, sizeof(text) - (size_t)n,
                      "%s{\"id\":\"id%d\",\"label\":\"L\",\"email\":\"e%d@x.com\",\"plan\":\"pro\","
                      "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"ok\"},"
                      "\"createdAt\":\"2026-11-11T00:00:00Z\"}",
                      i ? "," : "", i, i);
    }
    snprintf(text + n, sizeof(text) - (size_t)n, "]}");
    test_write_file(path, text);
    CHECK(store_open(&g_store, path) == ERR_IO);
    test_rmdir(dir);
}

static void duplicate_email_or_id_rejected(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);

    Account a1 = dummy(L"id1", L"Alice@Example.COM");
    CHECK(store_add(&g_store, &a1) == ERR_OK);
    Account a2 = dummy(L"id2", L"alice@example.com"); // trùng email, khác hoa thường
    CHECK(store_add(&g_store, &a2) == ERR_DUPLICATE);
    Account a3 = dummy(L"id1", L"other@example.com"); // trùng id
    CHECK(store_add(&g_store, &a3) == ERR_DUPLICATE);
    CHECK(g_store.state.count == 1);
    test_rmdir(dir);
}

static void unconfirmed_ownership_rejected(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);
    Account a = dummy(L"id1", L"user@example.com");
    a.ownership_confirmed = false;
    CHECK(store_add(&g_store, &a) == ERR_OWNERSHIP);
    CHECK(g_store.state.count == 0);
    test_rmdir(dir);
}

static void add_rejects_invalid_id_and_full_store(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);
    Account bad = dummy(L"Bad Id", L"user@example.com");
    CHECK(store_add(&g_store, &bad) == ERR_BAD_CREDENTIAL);

    for (int i = 0; i < STORE_MAX_ACCOUNTS; i++) {
        WCHAR id[ID_CAP] = L"id", email[EMAIL_CAP] = L"u";
        w_cat_uint(id, ID_CAP, (u32)i, 1);
        w_cat_uint(email, EMAIL_CAP, (u32)i, 1);
        w_cat(email, EMAIL_CAP, L"@example.com");
        Account a = dummy(id, email);
        CHECK(store_add(&g_store, &a) == ERR_OK);
    }
    Account extra = dummy(L"one-too-many", L"extra@example.com");
    CHECK(store_add(&g_store, &extra) == ERR_FULL);
    CHECK(g_store.state.count == STORE_MAX_ACCOUNTS);

    // đầy vẫn phải lưu và mở lại được
    CHECK(store_open(&g_reopened, path) == ERR_OK);
    CHECK(g_reopened.state.count == STORE_MAX_ACCOUNTS);
    test_rmdir(dir);
}

static void remove_active_clears_active(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);
    Account a1 = dummy(L"id1", L"user1@example.com");
    Account a2 = dummy(L"id2", L"user2@example.com");
    CHECK(store_add(&g_store, &a1) == ERR_OK);
    CHECK(store_add(&g_store, &a2) == ERR_OK);
    CHECK(store_set_active(&g_store, L"id1") == ERR_OK);
    CHECK_WSTR(g_store.state.active, L"id1");

    CHECK(store_remove(&g_store, L"id1") == ERR_OK);
    CHECK(g_store.state.active[0] == 0);
    CHECK(store_get(&g_store, L"id1") == NULL);
    CHECK(g_store.state.count == 1);
    CHECK(store_get(&g_store, L"id2") != NULL);

    CHECK(store_remove(&g_store, L"unknown") == ERR_NOT_FOUND);

    CHECK(store_open(&g_reopened, path) == ERR_OK);
    CHECK(g_reopened.state.active[0] == 0);
    CHECK(g_reopened.state.count == 1);
    test_rmdir(dir);
}

static void failed_save_leaves_memory_unchanged(void) {
    WCHAR dir[MAX_PATH], parent_file[MAX_PATH], bad_path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(parent_file, dir, L"parent_file");
    test_write_file(parent_file, "plain file");
    join(bad_path, parent_file, L"store.json"); // "thư mục cha" là một file thường -> không ghi được

    CHECK(store_open(&g_store, bad_path) == ERR_OK);
    CHECK(g_store.state.count == 0);
    Account a = dummy(L"id1", L"user@example.com");
    CHECK(store_add(&g_store, &a) == ERR_IO);
    CHECK(g_store.state.count == 0);
    CHECK(store_get(&g_store, L"id1") == NULL);
    test_rmdir(dir);
}

static void not_found_on_touch_and_status(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);
    CHECK(store_touch_last_used(&g_store, L"missing", L"2026-11-11T00:00:00Z") == ERR_NOT_FOUND);
    CHECK(store_set_label(&g_store, L"missing", L"New Name") == ERR_NOT_FOUND);
    CHECK(store_set_label(&g_store, NULL, L"New Name") == ERR_NOT_FOUND);
    CHECK(store_set_manual(&g_store, L"missing", false, NULL) == ERR_NOT_FOUND);
    test_rmdir(dir);
}

static void set_label_updates_trims_and_validates(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    test_write_file(path,
                    "{\"accounts\": [{\"id\":\"a\",\"label\":\"Pro #1\",\"email\":\"e@x.com\",\"plan\":\"ultra\","
                    "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"exhausted\","
                    "\"resetAt\":\"2026-11-11T04:00:00Z\",\"note\":\"rate limited\"},"
                    "\"createdAt\":\"2026-11-11T00:00:00Z\",\"lastUsedAt\":\"2026-11-11T01:00:00Z\"}],"
                    "\"active\":\"a\"}");
    CHECK(store_open(&g_store, path) == ERR_OK);

    // Đổi tên thành công: cắt khoảng trắng hai đầu và giữ nguyên mọi field khác
    CHECK(store_set_label(&g_store, L"a", L"  Tài khoản \"chính\"  ") == ERR_OK);
    const Account *a = store_get(&g_store, L"a");
    CHECK(a != NULL);
    if (a) CHECK_WSTR(a->label, L"Tài khoản \"chính\"");

    CHECK(store_open(&g_reopened, path) == ERR_OK);
    const Account *re = store_get(&g_reopened, L"a");
    CHECK(re != NULL);
    if (re) {
        CHECK_WSTR(re->label, L"Tài khoản \"chính\"");
        CHECK_WSTR(re->email, L"e@x.com");
        CHECK(re->plan == PLAN_ULTRA);
        CHECK(re->exhausted);
        CHECK_WSTR(re->reset_at, L"2026-11-11T04:00:00Z");
        CHECK_WSTR(re->note, L"rate limited");
        CHECK_WSTR(re->last_used_at, L"2026-11-11T01:00:00Z");
    }
    CHECK_WSTR(g_reopened.state.active, L"a");

    // Cùng tên (kể cả khác khoảng trắng hai đầu): không ghi lại đĩa
    DeleteFileW(path);
    CHECK(store_set_label(&g_store, L"a", L" Tài khoản \"chính\"\t") == ERR_OK);
    CHECK(!file_exists(path));

    // Tên rỗng, toàn khoảng trắng, NULL hoặc vượt quá LABEL_CAP bị từ chối
    CHECK(store_set_label(&g_store, L"a", L"") == ERR_INVALID);
    CHECK(store_set_label(&g_store, L"a", L" \t\r\n ") == ERR_INVALID);
    CHECK(store_set_label(&g_store, L"a", NULL) == ERR_INVALID);
    WCHAR too_long[LABEL_CAP + 2];
    for (int i = 0; i < LABEL_CAP; i++) too_long[i] = L'x';
    too_long[LABEL_CAP] = 0;
    CHECK(store_set_label(&g_store, L"a", too_long) == ERR_INVALID);
    CHECK(!file_exists(path));
    a = store_get(&g_store, L"a");
    if (a) CHECK_WSTR(a->label, L"Tài khoản \"chính\"");

    test_rmdir(dir);
}

static void set_label_failed_save_leaves_memory_unchanged(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);
    Account a = dummy(L"id1", L"user@example.com");
    CHECK(store_add(&g_store, &a) == ERR_OK);
    // Đổi đường dẫn sang nơi không ghi được để giả lập lỗi I/O khi lưu
    w_copy(g_store.path, MAX_PATH, L"");
    CHECK(store_set_label(&g_store, L"id1", L"Tên mới") == ERR_IO);
    const Account *cur = store_get(&g_store, L"id1");
    if (cur) CHECK_WSTR(cur->label, L"Account id1");
    test_rmdir(dir);
}

// Định dạng file phải khớp từng byte với serde_json::to_string_pretty của bản Tauri.
static void file_format_matches_tauri_app(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);

    // lưu state rỗng bằng một thao tác có ghi: thêm rồi xóa
    Account a = dummy(L"acc1", L"a@x.com");
    w_copy(a.label, LABEL_CAP, L"Pro #1");
    a.plan = PLAN_ULTRA;
    CHECK(store_add(&g_store, &a) == ERR_OK);
    CHECK(store_remove(&g_store, L"acc1") == ERR_OK);
    static char text[4096];
    CHECK(test_read_file(path, text, sizeof(text)) > 0);
    CHECK(strcmp(text, "{\n  \"accounts\": [],\n  \"active\": null\n}\n") == 0);

    CHECK(store_add(&g_store, &a) == ERR_OK);
    CHECK(store_set_active(&g_store, L"acc1") == ERR_OK);
    CHECK(store_touch_last_used(&g_store, L"acc1", L"2026-11-11T01:00:00Z") == ERR_OK);
    CHECK(store_set_manual(&g_store, L"acc1", true, L"2026-11-11T04:00:00Z") == ERR_OK);
    CHECK(test_read_file(path, text, sizeof(text)) > 0);
    const char *expected =
        "{\n"
        "  \"accounts\": [\n"
        "    {\n"
        "      \"id\": \"acc1\",\n"
        "      \"label\": \"Pro #1\",\n"
        "      \"email\": \"a@x.com\",\n"
        "      \"plan\": \"ultra\",\n"
        "      \"ownershipConfirmed\": true,\n"
        "      \"manualStatus\": {\n"
        "        \"state\": \"exhausted\",\n"
        "        \"resetAt\": \"2026-11-11T04:00:00Z\"\n"
        "      },\n"
        "      \"createdAt\": \"2026-11-11T00:00:00Z\",\n"
        "      \"lastUsedAt\": \"2026-11-11T01:00:00Z\"\n"
        "    }\n"
        "  ],\n"
        "  \"active\": \"acc1\"\n"
        "}\n";
    CHECK(strcmp(text, expected) == 0);
    if (strcmp(text, expected) != 0) printf("--- actual ---\n%s--- end ---\n", text);

    CHECK(store_set_manual(&g_store, L"acc1", false, L"2026-11-11T04:00:00Z") == ERR_OK); // "còn quota" bỏ giờ reset
    CHECK(test_read_file(path, text, sizeof(text)) > 0);
    CHECK(strstr(text, "\"manualStatus\": {\n        \"state\": \"ok\"\n      },") != NULL);
    CHECK(strstr(text, "resetAt") == NULL);
    test_rmdir(dir);
}

// File do bản Tauri ghi: có quota (kiểu mới lẫn kiểu cũ), field null, field lạ.
static void reads_files_written_by_tauri_app(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    test_write_file(
        path,
        "{\n"
        "  \"accounts\": [\n"
        "    {\n"
        "      \"id\": \"3f2b8c1e-9a4d-4e6f-8b7a-0c1d2e3f4a5b\",\n"
        "      \"label\": \"Pro #1\",\n"
        "      \"email\": \"user@example.com\",\n"
        "      \"plan\": \"pro\",\n"
        "      \"ownershipConfirmed\": true,\n"
        "      \"manualStatus\": { \"state\": \"ok\" },\n"
        "      \"createdAt\": \"2026-11-11T00:00:00.123456789Z\",\n"
        "      \"quota\": { \"fetchedAt\": \"2026-11-16T12:00:00Z\", \"groups\": [ { \"name\": \"Gemini Models\","
        " \"buckets\": [ { \"window\": \"weekly\", \"label\": \"Weekly Limit Remaining\", \"remainingPct\": 57,"
        " \"resetTime\": \"2026-11-21T06:21:34Z\" } ] } ] }\n"
        "    },\n"
        "    {\n"
        "      \"id\": \"old\",\n"
        "      \"label\": \"Ultra #1\",\n"
        "      \"email\": \"old@example.com\",\n"
        "      \"plan\": \"ultra\",\n"
        "      \"ownershipConfirmed\": true,\n"
        "      \"manualStatus\": { \"state\": \"exhausted\", \"resetAt\": \"2026-11-11T04:00:00.000Z\","
        " \"note\": \"rate limited\" },\n"
        "      \"createdAt\": \"2026-11-11T00:00:00Z\",\n"
        "      \"lastUsedAt\": null,\n"
        "      \"quota\": { \"fetchedAt\": \"2026-11-16T12:00:00Z\", \"models\": [ { \"label\": \"x\","
        " \"remainingPct\": 97 } ] },\n"
        "      \"futureField\": [1, 2, {\"a\": null}]\n"
        "    }\n"
        "  ],\n"
        "  \"active\": \"old\"\n"
        "}\n");
    CHECK(store_open(&g_store, path) == ERR_OK);
    CHECK(g_store.state.count == 2);
    CHECK_WSTR(g_store.state.active, L"old");
    const Account *first = store_get(&g_store, L"3f2b8c1e-9a4d-4e6f-8b7a-0c1d2e3f4a5b");
    CHECK(first != NULL);
    if (first) {
        CHECK(!first->exhausted);
        CHECK_WSTR(first->created_at, L"2026-11-11T00:00:00.123456789Z");
        CHECK(first->last_used_at[0] == 0);
    }
    const Account *old = store_get(&g_store, L"old");
    CHECK(old != NULL);
    if (old) {
        CHECK(old->plan == PLAN_ULTRA);
        CHECK(old->exhausted);
        CHECK_WSTR(old->reset_at, L"2026-11-11T04:00:00.000Z");
        CHECK_WSTR(old->note, L"rate limited");
        CHECK(old->last_used_at[0] == 0);
    }

    // file không có "active" -> không có tài khoản active
    test_write_file(path, "{\"accounts\": []}");
    CHECK(store_open(&g_store, path) == ERR_OK);
    CHECK(g_store.state.active[0] == 0);
    test_rmdir(dir);
}

static void note_survives_unrelated_change_and_clears_on_new_status(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    test_write_file(path,
                    "{\"accounts\": [{\"id\":\"a\",\"label\":\"L\",\"email\":\"e@x.com\",\"plan\":\"pro\","
                    "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"exhausted\","
                    "\"resetAt\":\"2026-11-11T04:00:00Z\",\"note\":\"rate limited\"},"
                    "\"createdAt\":\"2026-11-11T00:00:00Z\"}]}");
    CHECK(store_open(&g_store, path) == ERR_OK);
    CHECK(store_touch_last_used(&g_store, L"a", L"2026-11-11T01:00:00Z") == ERR_OK);
    static char text[4096];
    CHECK(test_read_file(path, text, sizeof(text)) > 0);
    CHECK(strstr(text, "\"note\": \"rate limited\"") != NULL);

    CHECK(store_set_manual(&g_store, L"a", true, L"2026-11-12T04:00:00Z") == ERR_OK);
    CHECK(test_read_file(path, text, sizeof(text)) > 0);
    CHECK(strstr(text, "note") == NULL);
    CHECK(strstr(text, "\"resetAt\": \"2026-11-12T04:00:00Z\"") != NULL);
    test_rmdir(dir);
}

static void unicode_and_escapes_roundtrip(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);
    Account a = dummy(L"id1", L"user@example.com");
    const WCHAR *label = L"Tài khoản \"chính\" \\ \xD83D\xDE00\n\t\x01";
    w_copy(a.label, LABEL_CAP, label);
    CHECK(store_add(&g_store, &a) == ERR_OK);

    CHECK(store_open(&g_reopened, path) == ERR_OK);
    const Account *found = store_get(&g_reopened, L"id1");
    CHECK(found != NULL);
    if (found) CHECK_WSTR(found->label, label);

    // ký tự điều khiển phải được escape, chữ Việt ghi thẳng UTF-8 như serde
    static char text[4096];
    CHECK(test_read_file(path, text, sizeof(text)) > 0);
    CHECK(strstr(text, "\\\"ch\xC3\xADnh\\\" \\\\ \xF0\x9F\x98\x80\\n\\t\\u0001") != NULL);
    test_rmdir(dir);
}

static void overlong_label_is_truncated_but_overlong_email_rejected(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    static char text[2048];
    char long_text[301];
    memset(long_text, 'x', 300);
    long_text[300] = 0;

    snprintf(text, sizeof(text),
             "{\"accounts\": [{\"id\":\"a\",\"label\":\"%s\",\"email\":\"e@x.com\",\"plan\":\"pro\","
             "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"ok\"},\"createdAt\":\"2026-11-11T00:00:00Z\"}]}",
             long_text);
    test_write_file(path, text);
    CHECK(store_open(&g_store, path) == ERR_OK);
    CHECK(g_store.state.count == 1);
    CHECK(w_len(g_store.state.accounts[0].label) == LABEL_CAP - 1);

    snprintf(text, sizeof(text),
             "{\"accounts\": [{\"id\":\"a\",\"label\":\"L\",\"email\":\"%s\",\"plan\":\"pro\","
             "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"ok\"},\"createdAt\":\"2026-11-11T00:00:00Z\"}]}",
             long_text);
    test_write_file(path, text);
    CHECK(store_open(&g_store, path) == ERR_IO);
    test_rmdir(dir);
}

static void set_active_writes_only_on_change(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);
    Account a = dummy(L"id1", L"user@example.com");
    CHECK(store_add(&g_store, &a) == ERR_OK);
    CHECK(store_set_active(&g_store, L"id1") == ERR_OK);

    DeleteFileW(path);
    CHECK(store_set_active(&g_store, L"id1") == ERR_OK); // không đổi -> không ghi
    CHECK(!file_exists(path));
    CHECK(store_set_active(&g_store, NULL) == ERR_OK); // đổi -> ghi
    CHECK(file_exists(path));
    CHECK(g_store.state.active[0] == 0);
    DeleteFileW(path);
    CHECK(store_set_active(&g_store, L"") == ERR_OK); // "" cũng là không có -> không đổi
    CHECK(!file_exists(path));
    test_rmdir(dir);
}


// Không đọc được thông tin file (khác với "không có file") phải là lỗi: nếu coi là store rỗng thì lần
// lưu kế tiếp sẽ ghi đè mất danh sách thật.
static void unreadable_path_is_an_error_not_an_empty_store(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"acc<ounts>.json"); // tên không hợp lệ: Windows báo lỗi khác "không tìm thấy"
    CHECK(store_open(&g_store, path) == ERR_IO);
    Account a = dummy(L"id1", L"user@example.com");
    CHECK(store_add(&g_store, &a) == ERR_IO); // mở lỗi rồi thì không được ghi gì nữa
    test_rmdir(dir);
}

// "__backup__" là slot nội bộ của vault; một tài khoản mang id đó mà bị xóa sẽ xóa luôn bản sao lưu.
// Hai tài khoản trùng id thì xóa một cái sẽ làm mất bản lưu của cái còn lại.
static void reserved_and_duplicate_ids_are_rejected(void) {
    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    join(path, dir, L"store.json");
    test_write_file(path,
                    "{\"accounts\": [{\"id\":\"__backup__\",\"label\":\"L\",\"email\":\"e@x.com\",\"plan\":\"pro\","
                    "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"ok\"},"
                    "\"createdAt\":\"2026-11-11T00:00:00Z\"}]}");
    CHECK(store_open(&g_store, path) == ERR_IO);

    test_write_file(path,
                    "{\"accounts\": ["
                    "{\"id\":\"same\",\"label\":\"A\",\"email\":\"a@x.com\",\"plan\":\"pro\","
                    "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"ok\"},\"createdAt\":\"2026-11-11T00:00:00Z\"},"
                    "{\"id\":\"same\",\"label\":\"B\",\"email\":\"b@x.com\",\"plan\":\"pro\","
                    "\"ownershipConfirmed\":true,\"manualStatus\":{\"state\":\"ok\"},\"createdAt\":\"2026-11-11T00:00:00Z\"}]}");
    CHECK(store_open(&g_store, path) == ERR_IO);

    DeleteFileW(path);
    CHECK(store_open(&g_store, path) == ERR_OK);
    Account reserved = dummy(L"__backup__", L"user@example.com");
    CHECK(store_add(&g_store, &reserved) == ERR_BAD_CREDENTIAL);
    CHECK(g_store.state.count == 0);
    test_rmdir(dir);
}

void test_store(void) {
    RUN(id_validation);
    RUN(roundtrip);
    RUN(missing_file_is_empty_state);
    RUN(corrupt_file_not_overwritten);
    RUN(wrong_schema_is_rejected);
    RUN(too_many_accounts_is_rejected_not_truncated);
    RUN(duplicate_email_or_id_rejected);
    RUN(unconfirmed_ownership_rejected);
    RUN(add_rejects_invalid_id_and_full_store);
    RUN(remove_active_clears_active);
    RUN(failed_save_leaves_memory_unchanged);
    RUN(not_found_on_touch_and_status);
    RUN(set_label_updates_trims_and_validates);
    RUN(set_label_failed_save_leaves_memory_unchanged);
    RUN(file_format_matches_tauri_app);
    RUN(reads_files_written_by_tauri_app);
    RUN(note_survives_unrelated_change_and_clears_on_new_status);
    RUN(unicode_and_escapes_roundtrip);
    RUN(overlong_label_is_truncated_but_overlong_email_rejected);
    RUN(set_active_writes_only_on_change);
    RUN(unreadable_path_is_an_error_not_an_empty_store);
    RUN(reserved_and_duplicate_ids_are_rejected);
}
