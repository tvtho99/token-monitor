// Test giao dịch chuyển tài khoản và đọc email từ credential (port từ bộ test của bản Tauri trước đây),
// dùng target/vault giả trong bộ nhớ.
#include "test.h"
#include "../switch.h"
#define wWinMain unused_helper_entry_in_tests
#include "../helper.c"
#undef wWinMain

// --- bản giả của SwitchEnv (tương đương FakeTarget + MemVault bên Rust) ---

typedef struct VaultSlot {
    bool used;
    WCHAR id[ID_CAP];
    Secret secret;
} VaultSlot;

typedef struct Fake {
    bool has_live;
    Secret live;
    const Secret *replace_live_after_read;
    int reads;
    ProcList blockers;
    int fail_write_on;    // lần ghi thứ N (đếm từ 1) trả lỗi; 0 = không
    int corrupt_write_on; // lần ghi thứ N "thành công" nhưng lưu byte sai
    bool fail_clear;
    int writes;
    int blocker_checks;
    int block_on_check;
    bool deny_delete;
    VaultSlot vault[8];
} Fake;

static Secret raw(const char *bytes, size_t len) {
    Secret s;
    memset(&s, 0, sizeof(s));
    memcpy(s.bytes, bytes, len);
    s.len = (u32)len;
    return s;
}

// Blob giả đúng cấu trúc agy (không phải token thật).
static Secret blob(const char *email, const char *refresh, const char *access) {
    char text[512];
    int n = snprintf(text, sizeof(text),
                     "{\"token\":{\"access_token\":\"%s\",\"refresh_token\":\"%s\",\"token_type\":\"Bearer\","
                     "\"expires_in\":3599},\"auth_method\":\"oauth\",\"id_token_email\":\"%s\",\"writer_id\":\"w\"}",
                     access, refresh, email);
    return raw(text, (size_t)n);
}

static bool secret_eq(const Secret *a, const Secret *b) {
    return a->len == b->len && memcmp(a->bytes, b->bytes, a->len) == 0;
}

static Err fake_read_live(void *ctx, Secret *out, bool *found) {
    Fake *f = ctx;
    *found = f->has_live;
    if (f->has_live) *out = f->live;
    if (f->replace_live_after_read) f->live = *f->replace_live_after_read;
    f->reads++;
    return ERR_OK;
}

static Err fake_write_live(void *ctx, const Secret *secret) {
    Fake *f = ctx;
    int n = ++f->writes;
    if (f->fail_write_on == n) return ERR_CRED;
    f->has_live = true;
    f->live = (f->corrupt_write_on == n) ? raw("corrupt", 7) : *secret;
    return ERR_OK;
}

static Err fake_clear_live(void *ctx) {
    Fake *f = ctx;
    if (f->fail_clear) return ERR_CRED;
    f->has_live = false;
    return ERR_OK;
}

static void fake_blockers(void *ctx, ProcList *out) {
    Fake *f = ctx;
    *out = f->blockers;
    if (++f->blocker_checks == f->block_on_check) {
        out->total = 1;
    }
}

static VaultSlot *vault_find(Fake *f, const WCHAR *id) {
    for (size_t i = 0; i < COUNT_OF(f->vault); i++) {
        if (f->vault[i].used && w_eq(f->vault[i].id, id)) return &f->vault[i];
    }
    return NULL;
}

static Err fake_vault_put(void *ctx, const WCHAR *id, const Secret *secret) {
    Fake *f = ctx;
    VaultSlot *slot = vault_find(f, id);
    for (size_t i = 0; !slot && i < COUNT_OF(f->vault); i++) {
        if (!f->vault[i].used) slot = &f->vault[i];
    }
    if (!slot) return ERR_CRED;
    slot->used = true;
    w_copy(slot->id, ID_CAP, id);
    slot->secret = *secret;
    return ERR_OK;
}

static Err fake_vault_get(void *ctx, const WCHAR *id, Secret *out, bool *found) {
    VaultSlot *slot = vault_find(ctx, id);
    *found = slot != NULL;
    if (slot) *out = slot->secret;
    return ERR_OK;
}

static Err fake_vault_delete(void *ctx, const WCHAR *id) {
    if (((Fake *)ctx)->deny_delete) return ERR_CRED;
    VaultSlot *slot = vault_find(ctx, id);
    if (slot) slot->used = false;
    return ERR_OK;
}

static int vault_count(const Fake *f) {
    int n = 0;
    for (size_t i = 0; i < COUNT_OF(f->vault); i++) n += f->vault[i].used;
    return n;
}

// --- fixture ---

static Fake g_fake;
static Store g_store;
static SwitchEnv g_env;
static WCHAR g_dir[MAX_PATH];
static Account g_a, g_b;
static SwitchResult g_result;

static void set_live(Secret s) {
    g_fake.has_live = true;
    g_fake.live = s;
}

static void fixture_begin(void) {
    memset(&g_fake, 0, sizeof(g_fake));
    g_env.ctx = &g_fake;
    g_env.read_live = fake_read_live;
    g_env.write_live = fake_write_live;
    g_env.clear_live = fake_clear_live;
    g_env.blockers = fake_blockers;
    g_env.vault_put = fake_vault_put;
    g_env.vault_get = fake_vault_get;
    g_env.vault_delete = fake_vault_delete;

    test_tmpdir(g_dir, MAX_PATH);
    WCHAR path[MAX_PATH];
    w_copy(path, MAX_PATH, g_dir);
    w_cat(path, MAX_PATH, L"\\store.json");
    CHECK(store_open(&g_store, path) == ERR_OK);
}

static void fixture_end(void) {
    test_rmdir(g_dir);
}

static bool linked_email(const void *expected, const WCHAR *email) {
    return same_account(expected, email);
}

static Err capture_for(const WCHAR *email, Account *out) {
    return switch_capture_current(&g_env, &g_store, linked_email, email, out);
}

// A and B already have local snapshots. The live-write count starts at zero.
static void setup_two_accounts(void) {
    fixture_begin();
    memset(&g_a, 0, sizeof(g_a));
    memset(&g_b, 0, sizeof(g_b));
    set_live(blob("a@x.com", "rtA", "acc1"));
    CHECK(capture_for(L"a@x.com", &g_a) == ERR_OK);
    set_live(blob("b@x.com", "rtB", "acc1"));
    CHECK(capture_for(L"b@x.com", &g_b) == ERR_OK);
    g_fake.writes = 0;
}

static bool vault_has(const WCHAR *id, Secret *out) {
    bool found = false;
    Secret tmp;
    CHECK(fake_vault_get(&g_fake, id, &tmp, &found) == ERR_OK);
    if (found && out) *out = tmp;
    return found;
}

// --- identity ---

static void identity_reads_email(void) {
    WCHAR email[EMAIL_CAP];
    Secret s = blob("alice@example.com", "my_refresh_token_123", "acc");
    CHECK(identity_email(&s, email, EMAIL_CAP) == ERR_OK);
    CHECK_WSTR(email, L"alice@example.com");

    const char *no_token = "{\"id_token_email\": \"bob@example.com\"}";
    s = raw(no_token, strlen(no_token));
    CHECK(identity_email(&s, email, EMAIL_CAP) == ERR_OK);
    CHECK_WSTR(email, L"bob@example.com");
}

static void identity_rejects_bad_blobs(void) {
    static const char *const BAD[] = {
        "{\"token\": {\"refresh_token\": \"abc\"}}",
        "{\"id_token_email\": \"\"}",
        "{\"id_token_email\": \"   \"}",
        "{\"id_token_email\": null}",
        "{\"id_token_email\": 5}",
        "{ not a valid json ",
        "\"just a string\"",
        "[\"id_token_email\"]",
    };
    WCHAR email[EMAIL_CAP];
    for (size_t i = 0; i < COUNT_OF(BAD); i++) {
        Secret s = raw(BAD[i], strlen(BAD[i]));
        CHECK(identity_email(&s, email, EMAIL_CAP) == ERR_BAD_CREDENTIAL);
    }
    Secret empty = raw("", 0);
    CHECK(identity_email(&empty, email, EMAIL_CAP) == ERR_BAD_CREDENTIAL);
    Secret non_utf8 = raw("\xff\xfe\xfd", 3);
    CHECK(identity_email(&non_utf8, email, EMAIL_CAP) == ERR_BAD_CREDENTIAL);

    // email dài quá chỗ chứa cũng là blob không dùng được, không được cắt bớt
    char long_blob[700];
    char long_email[400];
    memset(long_email, 'a', sizeof(long_email) - 1);
    long_email[sizeof(long_email) - 1] = 0;
    int n = snprintf(long_blob, sizeof(long_blob), "{\"id_token_email\": \"%s\"}", long_email);
    Secret s = raw(long_blob, (size_t)n);
    CHECK(identity_email(&s, email, EMAIL_CAP) == ERR_BAD_CREDENTIAL);
}

static void same_account_trims_and_ignores_case(void) {
    CHECK(same_account(L"alice@example.com", L"alice@example.com"));
    CHECK(same_account(L"Alice@Example.COM", L"alice@example.com"));
    CHECK(same_account(L"  alice@example.com  ", L"ALICE@EXAMPLE.COM"));
    CHECK(same_account(L"\talice@example.com\n", L"alice@example.com"));
    CHECK(!same_account(L"alice@example.com", L"bob@example.com"));
    CHECK(!same_account(L"alice@example.com", L"alice@example.co"));
}

// --- capture ---

static void capture_fills_account(void) {
    setup_two_accounts();
    CHECK(account_id_valid(g_a.id));
    CHECK(w_len(g_a.id) == 36 && g_a.id[8] == L'-' && g_a.id[14] == L'4'); // uuid v4
    CHECK(!w_eq(g_a.id, g_b.id));
    CHECK_WSTR(g_a.label, L"a@x.com");
    CHECK_WSTR(g_a.email, L"a@x.com");
    CHECK(g_a.plan == PLAN_UNKNOWN && g_b.plan == PLAN_UNKNOWN);
    CHECK(g_a.ownership_confirmed && !g_a.exhausted);
    i64 created = 0;
    CHECK(time_parse_iso(g_a.created_at, &created));
    CHECK(g_a.last_used_at[0] == 0);
    CHECK(g_store.state.count == 2);
    Secret snap;
    Secret expected = blob("a@x.com", "rtA", "acc1");
    CHECK(vault_has(g_a.id, &snap) && secret_eq(&snap, &expected));
    fixture_end();
}

static void capture_uses_only_the_linked_live_session(void) {
    fixture_begin();
    Secret original = blob("a@x.com", "rtA", "accA");
    Secret updated = blob("b@x.com", "rtB", "accB");
    set_live(original);
    g_fake.replace_live_after_read = &updated;

    const char *request_text = "{\"command\":\"capture\",\"oauthEmails\":[\"A@X.COM\"],"
                               "\"email\":\"spoof@x.com\",\"label\":\"Spoofed\","
                               "\"plan\":\"ultra\",\"ownershipConfirmed\":false}";
    JsonVal request, oauth;
    CHECK(json_parse(request_text, strlen(request_text), &request));
    CHECK(json_get(request, "oauthEmails", &oauth));
    CommandResult result = {0};
    CHECK(execute_command(&g_env, &g_store, NULL, false, L"capture", request, oauth, &result) == NULL);
    CHECK(g_fake.reads == 1 && secret_eq(&g_fake.live, &updated));
    CHECK(g_store.state.count == 1);
    const Account *saved = &g_store.state.accounts[0];
    CHECK_WSTR(saved->email, L"a@x.com");
    CHECK_WSTR(saved->label, L"a@x.com");
    CHECK(saved->plan == PLAN_UNKNOWN && saved->ownership_confirmed);
    Secret snapshot = {0};
    CHECK(vault_has(saved->id, &snapshot) && secret_eq(&snapshot, &original));

    char response[2048];
    Out output = { .buf = response, .cap = sizeof(response) };
    LiveInfo live = {0};
    write_success_json(&output, &g_store, &live);
    JsonVal response_json, accounts, cursor = {0}, account, plan;
    CHECK(!output.overflow && json_parse(response, output.len, &response_json));
    CHECK(json_get(response_json, "accounts", &accounts));
    CHECK(json_next(accounts, &cursor, &account));
    CHECK(json_get(account, "plan", &plan) && json_type(plan) == JSON_NULL);
    fixture_end();
}

static void capture_keeps_long_email_without_truncating_label(void) {
    fixture_begin();
    char email[EMAIL_CAP];
    memset(email, 'a', LABEL_CAP);
    strcpy(email + LABEL_CAP, "@example.test");
    WCHAR wide_email[EMAIL_CAP];
    CHECK(MultiByteToWideChar(CP_UTF8, 0, email, -1, wide_email, COUNT_OF(wide_email)) > 0);
    set_live(blob(email, "rt", "acc"));
    Account out;
    CHECK(capture_for(wide_email, &out) == ERR_OK);
    CHECK_WSTR(out.email, wide_email);
    CHECK_WSTR(out.label, L"");
    fixture_end();
}

static void capture_same_email_twice_is_duplicate(void) {
    fixture_begin();
    Secret original = blob("dup@x.com", "rt1", "acc1");
    set_live(original);
    Account out;
    CHECK(capture_for(L"dup@x.com", &out) == ERR_OK);
    set_live(blob("DUP@x.com", "rt2", "acc2"));
    CHECK(capture_for(L"dup@x.com", NULL) == ERR_DUPLICATE);
    CHECK(g_store.state.count == 1 && vault_count(&g_fake) == 1);
    Secret saved;
    CHECK(vault_has(out.id, &saved) && secret_eq(&saved, &original));
    fixture_end();
}

static void capture_no_live(void) {
    fixture_begin();
    CHECK(capture_for(L"user@x.com", NULL) == ERR_NOT_FOUND);
    CHECK(g_store.state.count == 0 && vault_count(&g_fake) == 0);
    fixture_end();
}

static void capture_invalid_blob(void) {
    fixture_begin();
    set_live(raw("invalid json blob", 17));
    CHECK(capture_for(L"user@x.com", NULL) == ERR_BAD_CREDENTIAL);
    CHECK(g_store.state.count == 0 && vault_count(&g_fake) == 0);
    fixture_end();
}

static void capture_store_failure_cleans_vault(void) {
    memset(&g_fake, 0, sizeof(g_fake));
    fixture_begin();
    WCHAR blocker[MAX_PATH], bad_path[MAX_PATH];
    w_copy(blocker, MAX_PATH, g_dir);
    w_cat(blocker, MAX_PATH, L"\\blocker_file");
    test_write_file(blocker, "content");
    w_copy(bad_path, MAX_PATH, blocker);
    w_cat(bad_path, MAX_PATH, L"\\store.json");
    CHECK(store_open(&g_store, bad_path) == ERR_OK);

    set_live(blob("user@x.com", "rt", "acc"));
    CHECK(capture_for(L"user@x.com", NULL) == ERR_IO);
    CHECK(vault_count(&g_fake) == 0); // không để snapshot mồ côi
    fixture_end();
}

// --- reconcile ---

static void reconcile_live_matches_b(void) {
    setup_two_accounts();
    set_live(blob("b@x.com", "rtB", "acc2"));
    LiveInfo live;
    CHECK(switch_reconcile(&g_env, &g_store, &live) == ERR_OK);
    CHECK(live.kind == LIVE_KNOWN);
    CHECK_WSTR(live.account_id, g_b.id);
    CHECK_WSTR(live.email, L"b@x.com");
    CHECK_WSTR(g_store.state.active, g_b.id);
    fixture_end();
}

static void reconcile_unknown_email_clears_active(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    set_live(blob("unknown@x.com", "rtU", "accU"));
    LiveInfo live;
    CHECK(switch_reconcile(&g_env, &g_store, &live) == ERR_OK);
    CHECK(live.kind == LIVE_UNKNOWN);
    CHECK_WSTR(live.email, L"unknown@x.com");
    CHECK(live.account_id[0] == 0);
    CHECK(g_store.state.active[0] == 0);
    fixture_end();
}

static void reconcile_no_live_clears_active(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    g_fake.has_live = false;
    LiveInfo live;
    CHECK(switch_reconcile(&g_env, &g_store, &live) == ERR_OK);
    CHECK(live.kind == LIVE_NONE);
    CHECK(g_store.state.active[0] == 0);
    fixture_end();
}

static void reconcile_invalid_blob_clears_active(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    set_live(raw("invalid blob", 12));
    LiveInfo live;
    CHECK(switch_reconcile(&g_env, &g_store, &live) == ERR_OK);
    CHECK(live.kind == LIVE_BAD);
    CHECK(g_store.state.active[0] == 0);
    fixture_end();
}

// --- switch ---

static void switch_success(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    set_live(blob("a@x.com", "rtA", "acc1"));
    const Account *b = store_get(&g_store, g_b.id);
    CHECK(b && b->last_used_at[0] == 0);

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_OK);

    Secret b_snap;
    CHECK(vault_has(g_b.id, &b_snap));
    CHECK(g_fake.has_live && secret_eq(&g_fake.live, &b_snap));
    CHECK_WSTR(g_store.state.active, g_b.id);
    b = store_get(&g_store, g_b.id);
    CHECK(b && b->last_used_at[0] != 0);
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

static void switch_writes_back_refreshed_token(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    Secret refreshed = blob("a@x.com", "rtA", "acc2"); // agy đã refresh access token
    set_live(refreshed);

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_OK);
    Secret a_snap;
    CHECK(vault_has(g_a.id, &a_snap) && secret_eq(&a_snap, &refreshed));
    fixture_end();
}

static void switch_no_write_back_when_live_is_other_account(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    Secret before;
    CHECK(vault_has(g_a.id, &before));
    set_live(blob("other@x.com", "rtOther", "accOther")); // user đã login tay tài khoản khác

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_OK);
    Secret after;
    CHECK(vault_has(g_a.id, &after) && secret_eq(&after, &before));
    fixture_end();
}

static void switch_preserves_saved_account_when_live_is_incomplete(void) {
    setup_two_accounts();
    Secret before;
    CHECK(vault_has(g_a.id, &before));
    const char *incomplete = "{\"id_token_email\":\"a@x.com\"}";
    set_live(raw(incomplete, strlen(incomplete)));

    LiveInfo live;
    CHECK(switch_read_live(&g_env, &g_store, &live) == ERR_OK);
    CHECK(live.kind == LIVE_BAD);
    switch_to(&g_env, &g_store, g_a.id, &g_result);
    CHECK(g_result.err == ERR_OK);
    Secret after;
    CHECK(vault_has(g_a.id, &after) && secret_eq(&after, &before));
    CHECK(secret_eq(&g_fake.live, &before));
    fixture_end();
}


static void switch_blocked(void) {
    setup_two_accounts();
    Secret initial = blob("a@x.com", "rtA", "acc1");
    set_live(initial);
    g_fake.blockers.count = 1;
    g_fake.blockers.total = 1;
    g_fake.blockers.items[0].pid = 1234;
    w_copy(g_fake.blockers.items[0].name, PROC_NAME_CAP, L"antigravity.exe");

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_BLOCKED);
    CHECK(g_result.blockers.total == 1 && g_result.blockers.items[0].pid == 1234);
    CHECK(secret_eq(&g_fake.live, &initial));
    CHECK(g_fake.writes == 0);
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

static void switch_rollback_on_write_failure(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    Secret original = blob("a@x.com", "rtA", "acc1");
    set_live(original);
    g_fake.fail_write_on = 1;

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_SWITCH_FAILED);
    CHECK(g_result.cause == ERR_CRED);
    CHECK(g_result.rolled_back);
    CHECK(g_fake.has_live && secret_eq(&g_fake.live, &original));
    CHECK_WSTR(g_store.state.active, g_a.id);
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

static void switch_rollback_on_verify_failure(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    Secret original = blob("a@x.com", "rtA", "acc1");
    set_live(original);
    g_fake.corrupt_write_on = 1;

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_SWITCH_FAILED);
    CHECK(g_result.cause == ERR_VERIFY);
    CHECK(g_result.rolled_back);
    CHECK(g_fake.has_live && secret_eq(&g_fake.live, &original));
    CHECK_WSTR(g_store.state.active, g_a.id);
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

static void switch_rollback_failure_keeps_backup(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    Secret original = blob("a@x.com", "rtA", "acc1");
    set_live(original);
    g_fake.corrupt_write_on = 1; // ghi snapshot hỏng
    g_fake.fail_write_on = 2;    // ghi khôi phục cũng lỗi

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_SWITCH_FAILED);
    CHECK(!g_result.rolled_back);
    CHECK_WSTR(g_store.state.active, g_a.id);
    // backup là bản gốc duy nhất còn lại: phải còn nguyên từng byte
    Secret backup;
    CHECK(vault_has(BACKUP_SLOT, &backup) && secret_eq(&backup, &original));
    fixture_end();
}

static void switch_rollback_when_no_live(void) {
    setup_two_accounts();
    g_fake.has_live = false;
    g_fake.fail_write_on = 1;

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_SWITCH_FAILED);
    CHECK(g_result.rolled_back);
    CHECK(!g_fake.has_live);
    CHECK(g_store.state.active[0] == 0);
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

static void switch_rollback_when_no_live_and_clear_fails(void) {
    setup_two_accounts();
    g_fake.has_live = false;
    g_fake.corrupt_write_on = 1; // để lại credential sai...
    g_fake.fail_clear = true;    // ...và không xóa lại được

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_SWITCH_FAILED);
    CHECK(!g_result.rolled_back);
    fixture_end();
}

static void switch_unknown_account_id(void) {
    setup_two_accounts();
    switch_to(&g_env, &g_store, L"unknown-id", &g_result);
    CHECK(g_result.err == ERR_NOT_FOUND);
    CHECK(g_fake.writes == 0);
    fixture_end();
}

static void switch_backup_slot_rejected(void) {
    setup_two_accounts();
    Secret initial = blob("a@x.com", "rtA", "acc1");
    set_live(initial);
    Secret a_before, b_before, a_after, b_after;
    CHECK(vault_has(g_a.id, &a_before) && vault_has(g_b.id, &b_before));

    switch_to(&g_env, &g_store, BACKUP_SLOT, &g_result);
    CHECK(g_result.err == ERR_NOT_FOUND);
    CHECK(g_fake.writes == 0);
    CHECK(secret_eq(&g_fake.live, &initial));
    CHECK(vault_has(g_a.id, &a_after) && secret_eq(&a_after, &a_before));
    CHECK(vault_has(g_b.id, &b_after) && secret_eq(&b_after, &b_before));
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

static void switch_id_in_vault_but_not_in_store(void) {
    setup_two_accounts();
    Secret initial = blob("a@x.com", "rtA", "acc1");
    set_live(initial);
    Secret orphan = blob("orphan@x.com", "rtO", "accO");
    CHECK(fake_vault_put(&g_fake, L"orphan_account_in_vault", &orphan) == ERR_OK);

    switch_to(&g_env, &g_store, L"orphan_account_in_vault", &g_result);
    CHECK(g_result.err == ERR_NOT_FOUND);
    CHECK(g_fake.writes == 0);
    CHECK(secret_eq(&g_fake.live, &initial));
    fixture_end();
}

static void switch_snapshot_missing_from_vault(void) {
    setup_two_accounts();
    Secret initial = blob("a@x.com", "rtA", "acc1");
    set_live(initial);
    CHECK(fake_vault_delete(&g_fake, g_b.id) == ERR_OK);

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_NOT_FOUND);
    CHECK(g_fake.writes == 0);
    CHECK(secret_eq(&g_fake.live, &initial));
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

static void switch_pending_backup_rejected(void) {
    setup_two_accounts();
    Secret initial = blob("a@x.com", "rtA", "acc1");
    set_live(initial);
    Secret seeded = blob("backup@x.com", "rtBackup", "accBackup");
    CHECK(fake_vault_put(&g_fake, BACKUP_SLOT, &seeded) == ERR_OK);

    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_PENDING_BACKUP);
    CHECK(g_fake.writes == 0);
    CHECK(secret_eq(&g_fake.live, &initial));
    Secret backup;
    CHECK(vault_has(BACKUP_SLOT, &backup) && secret_eq(&backup, &seeded)); // không được đè
    fixture_end();
}

// --- remove ---

static void remove_deletes_metadata_and_snapshot_but_not_live(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    Secret live_before = blob("a@x.com", "rtA", "acc1");
    set_live(live_before);

    CHECK(switch_remove(&g_env, &g_store, g_a.id) == ERR_OK);
    CHECK(store_get(&g_store, g_a.id) == NULL);
    CHECK(!vault_has(g_a.id, NULL));
    CHECK(vault_has(g_b.id, NULL));
    CHECK(g_store.state.active[0] == 0);
    CHECK(g_fake.has_live && secret_eq(&g_fake.live, &live_before));
    CHECK(g_fake.writes == 0);

    CHECK(switch_remove(&g_env, &g_store, L"unknown") == ERR_NOT_FOUND);
    fixture_end();
}

// Bản lưu trong vault bị hỏng (rỗng, hoặc là login của người khác) không được phép ghi đè login đang dùng:
// ghi xong thì verify vẫn khớp, backup bị xóa, và user mất login.
static void switch_refuses_corrupt_snapshot(void) {
    setup_two_accounts();
    Secret original = blob("a@x.com", "rtA", "acc1");
    set_live(original);
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);

    Secret empty = raw("", 0);
    CHECK(fake_vault_put(&g_fake, g_b.id, &empty) == ERR_OK);
    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_BAD_CREDENTIAL);
    CHECK(g_fake.writes == 0);
    CHECK(g_fake.has_live && secret_eq(&g_fake.live, &original));
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    CHECK_WSTR(g_store.state.active, g_a.id);

    Secret someone_else = blob("other@x.com", "rtO", "accO");
    CHECK(fake_vault_put(&g_fake, g_b.id, &someone_else) == ERR_OK);
    switch_to(&g_env, &g_store, g_b.id, &g_result);
    CHECK(g_result.err == ERR_BAD_CREDENTIAL);
    CHECK(g_fake.writes == 0);
    CHECK(g_fake.has_live && secret_eq(&g_fake.live, &original));
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

// "Chuyển" sang chính tài khoản đang dùng không được ghi bản lưu cũ đè lên token agy vừa refresh.
static void switch_to_active_account_keeps_refreshed_token(void) {
    setup_two_accounts();
    CHECK(store_set_active(&g_store, g_a.id) == ERR_OK);
    Secret refreshed = blob("a@x.com", "rtA", "acc2");
    set_live(refreshed);

    switch_to(&g_env, &g_store, g_a.id, &g_result);
    CHECK(g_result.err == ERR_OK);
    CHECK(g_fake.has_live && secret_eq(&g_fake.live, &refreshed));
    Secret snap;
    CHECK(vault_has(g_a.id, &snap) && secret_eq(&snap, &refreshed));
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    CHECK_WSTR(g_store.state.active, g_a.id);
    fixture_end();
}

// Giao diện truyền id bằng con trỏ nằm ngay trong store. Kết quả phải giống hệt khi truyền một bản sao,
// kể cả khi thao tác làm dồn mảng tài khoản.
static void ids_pointing_into_store_are_safe(void) {
    setup_two_accounts();
    set_live(blob("b@x.com", "rtB", "acc1"));
    CHECK(store_set_active(&g_store, g_b.id) == ERR_OK);

    switch_to(&g_env, &g_store, g_store.state.accounts[0].id, &g_result);
    CHECK(g_result.err == ERR_OK);
    CHECK_WSTR(g_store.state.active, g_a.id);

    // xóa A (mục đầu): mảng bị dồn lên, id trỏ vào đó sẽ thành id của B nếu không chép ra trước
    CHECK(switch_remove(&g_env, &g_store, g_store.state.accounts[0].id) == ERR_OK);
    CHECK(!vault_has(g_a.id, NULL));
    CHECK(vault_has(g_b.id, NULL));
    CHECK(g_store.state.count == 1);
    CHECK_WSTR(g_store.state.accounts[0].id, g_b.id);
    fixture_end();
}


static void capture_revalidates_expected_email(void) {
    fixture_begin();
    set_live(blob("other@x.com", "rt", "access"));
    CHECK(capture_for(L"desired@x.com", NULL) == ERR_OAUTH_REQUIRED);
    CHECK(g_store.state.count == 0 && vault_count(&g_fake) == 0);
    fixture_end();
}

static void capture_rejects_an_identity_without_a_session(void) {
    fixture_begin();
    const char *identity_only = "{\"id_token_email\":\"a@x.com\"}";
    set_live(raw(identity_only, strlen(identity_only)));
    CHECK(capture_for(L"a@x.com", NULL) == ERR_BAD_CREDENTIAL);
    CHECK(g_store.state.count == 0 && vault_count(&g_fake) == 0);
    fixture_end();
}

static void new_process_before_write_blocks_switch(void) {
    setup_two_accounts();
    Secret initial = g_fake.live;
    g_fake.block_on_check = 2;
    switch_to(&g_env, &g_store, g_a.id, &g_result);
    CHECK(g_result.err == ERR_BLOCKED);
    CHECK(g_fake.writes == 0);
    CHECK(secret_eq(&g_fake.live, &initial));
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

static void metadata_failure_reports_verified_switch(void) {
    setup_two_accounts();
    g_store.path[0] = 0;
    switch_to(&g_env, &g_store, g_a.id, &g_result);
    CHECK(g_result.err == ERR_METADATA_AFTER_SWITCH);
    CHECK(g_fake.writes == 1);
    WCHAR email[EMAIL_CAP];
    CHECK(identity_email(&g_fake.live, email, EMAIL_CAP) == ERR_OK);
    CHECK_WSTR(email, L"a@x.com");
    CHECK(!vault_has(BACKUP_SLOT, NULL));
    fixture_end();
}

static void delete_failure_preserves_retryable_account(void) {
    setup_two_accounts();
    Secret initial = g_fake.live;
    g_fake.deny_delete = true;
    CHECK(switch_remove(&g_env, &g_store, g_b.id) == ERR_CRED);
    CHECK(store_get(&g_store, g_b.id) != NULL);
    CHECK(vault_has(g_b.id, NULL));
    g_fake.deny_delete = false;
    CHECK(switch_remove(&g_env, &g_store, g_b.id) == ERR_OK);
    CHECK(store_get(&g_store, g_b.id) == NULL);
    CHECK(!vault_has(g_b.id, NULL));
    CHECK(secret_eq(&g_fake.live, &initial));
    fixture_end();
}

static void metadata_delete_failure_restores_snapshot(void) {
    setup_two_accounts();
    g_store.path[0] = 0;
    Secret before;
    CHECK(vault_has(g_b.id, &before));
    CHECK(switch_remove(&g_env, &g_store, g_b.id) == ERR_IO);
    Secret after;
    CHECK(store_get(&g_store, g_b.id) != NULL);
    CHECK(vault_has(g_b.id, &after) && secret_eq(&before, &after));
    fixture_end();
}

static ProcList g_guard_scan_result;
static ProcList g_guard_stop_result;
static bool g_guard_stop_return;
static int g_guard_scan_calls;
static int g_guard_stop_calls;
static ProcList g_guard_last_approved;

static void fake_guard_scan(const GuardRoots *roots, ProcList *out) {
    (void)roots;
    g_guard_scan_calls++;
    *out = g_guard_scan_result;
}

static bool fake_guard_stop(const GuardRoots *roots, const ProcList *approved, ProcList *remaining) {
    (void)roots;
    g_guard_stop_calls++;
    g_guard_last_approved = *approved;
    *remaining = g_guard_stop_result;
    return g_guard_stop_return;
}

static void stop_blockers_command_handles_scan_consent_and_errors(void) {
    ProcGuardOps ops = { fake_guard_scan, fake_guard_stop };
    GuardRoots roots = {0};
    CommandResult res;
    JsonVal req;

    const char *scan_req = "{\"command\":\"stopBlockers\"}";
    CHECK(json_parse(scan_req, strlen(scan_req), &req));

    // Fails closed when roots are not ready.
    memset(&res, 0, sizeof(res));
    g_guard_scan_calls = g_guard_stop_calls = 0;
    CHECK(strcmp(stop_blockers_with_ops(&ops, &roots, false, req, &res), "processScanFailed") == 0);
    CHECK(g_guard_scan_calls == 0 && g_guard_stop_calls == 0);

    // Fails closed when scan fails.
    memset(&g_guard_scan_result, 0, sizeof(g_guard_scan_result));
    g_guard_scan_result.scan_failed = true;
    memset(&res, 0, sizeof(res));
    CHECK(strcmp(stop_blockers_with_ops(&ops, &roots, true, req, &res), "processScanFailed") == 0);

    // Returns blocked with process metadata when blockers are running.
    memset(&g_guard_scan_result, 0, sizeof(g_guard_scan_result));
    g_guard_scan_result.count = 1;
    g_guard_scan_result.total = 1;
    g_guard_scan_result.items[0].pid = 42;
    g_guard_scan_result.items[0].started_at = 0x0123456789abcdefULL;
    w_copy(g_guard_scan_result.items[0].name, PROC_NAME_CAP, L"agy.exe");
    memset(&res, 0, sizeof(res));
    CHECK(strcmp(stop_blockers_with_ops(&ops, &roots, true, req, &res), "blocked") == 0);
    CHECK(res.blockers.count == 1 && res.blockers.items[0].pid == 42);

    // Returns NULL when no blockers are running.
    memset(&g_guard_scan_result, 0, sizeof(g_guard_scan_result));
    memset(&res, 0, sizeof(res));
    CHECK(stop_blockers_with_ops(&ops, &roots, true, req, &res) == NULL);

    // Invalid approvedBlockers rejected without calling stop.
    const char *bad_req = "{\"command\":\"stopBlockers\",\"approvedBlockers\":[{\"pid\":0}]}";
    CHECK(json_parse(bad_req, strlen(bad_req), &req));
    memset(&res, 0, sizeof(res));
    g_guard_stop_calls = 0;
    CHECK(strcmp(stop_blockers_with_ops(&ops, &roots, true, req, &res), "invalid") == 0);
    CHECK(g_guard_stop_calls == 0);

    // Changed blockers rejected.
    const char *ok_req = "{\"command\":\"stopBlockers\",\"approvedBlockers\":[{\"pid\":42,\"name\":\"agy.exe\",\"startedAt\":\"0123456789abcdef\"}]}";
    CHECK(json_parse(ok_req, strlen(ok_req), &req));
    memset(&g_guard_stop_result, 0, sizeof(g_guard_stop_result));
    g_guard_stop_return = false;
    memset(&res, 0, sizeof(res));
    CHECK(strcmp(stop_blockers_with_ops(&ops, &roots, true, req, &res), "processesChanged") == 0);
    CHECK(g_guard_stop_calls == 1 && g_guard_last_approved.count == 1 && g_guard_last_approved.items[0].pid == 42);

    // Stop scan failure fails closed.
    g_guard_stop_return = false;
    g_guard_stop_result.scan_failed = true;
    memset(&res, 0, sizeof(res));
    CHECK(strcmp(stop_blockers_with_ops(&ops, &roots, true, req, &res), "processScanFailed") == 0);

    // Approved stop succeeding with zero remaining blockers returns NULL.
    memset(&g_guard_stop_result, 0, sizeof(g_guard_stop_result));
    g_guard_stop_return = true;
    memset(&res, 0, sizeof(res));
    CHECK(stop_blockers_with_ops(&ops, &roots, true, req, &res) == NULL);
}

void test_switch(void) {
    RUN(stop_blockers_command_handles_scan_consent_and_errors);
    RUN(new_process_before_write_blocks_switch);
    RUN(metadata_failure_reports_verified_switch);
    RUN(delete_failure_preserves_retryable_account);
    RUN(metadata_delete_failure_restores_snapshot);
    RUN(capture_revalidates_expected_email);
    RUN(capture_rejects_an_identity_without_a_session);
    RUN(identity_reads_email);
    RUN(identity_rejects_bad_blobs);
    RUN(same_account_trims_and_ignores_case);
    RUN(capture_fills_account);
    RUN(capture_uses_only_the_linked_live_session);
    RUN(capture_keeps_long_email_without_truncating_label);
    RUN(capture_same_email_twice_is_duplicate);
    RUN(capture_no_live);
    RUN(capture_invalid_blob);
    RUN(capture_store_failure_cleans_vault);
    RUN(reconcile_live_matches_b);
    RUN(reconcile_unknown_email_clears_active);
    RUN(reconcile_no_live_clears_active);
    RUN(reconcile_invalid_blob_clears_active);
    RUN(switch_success);
    RUN(switch_writes_back_refreshed_token);
    RUN(switch_no_write_back_when_live_is_other_account);
    RUN(switch_preserves_saved_account_when_live_is_incomplete);
    RUN(switch_blocked);
    RUN(switch_rollback_on_write_failure);
    RUN(switch_rollback_on_verify_failure);
    RUN(switch_rollback_failure_keeps_backup);
    RUN(switch_rollback_when_no_live);
    RUN(switch_rollback_when_no_live_and_clear_fails);
    RUN(switch_unknown_account_id);
    RUN(switch_backup_slot_rejected);
    RUN(switch_id_in_vault_but_not_in_store);
    RUN(switch_snapshot_missing_from_vault);
    RUN(switch_pending_backup_rejected);
    RUN(remove_deletes_metadata_and_snapshot_but_not_live);
    RUN(switch_refuses_corrupt_snapshot);
    RUN(switch_to_active_account_keeps_refreshed_token);
    RUN(ids_pointing_into_store_are_safe);
}
