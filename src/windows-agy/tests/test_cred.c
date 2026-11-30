#include "test.h"
#include "../cred.h"

static void no_blockers(void *ctx, ProcList *out) {
    (void)ctx;
    *out = (ProcList){0};
}

static Secret test_login(const char *email, const char *tag) {
    Secret secret = {0};
    int len = snprintf((char *)secret.bytes, sizeof(secret.bytes),
                       "{\"token\":{\"access_token\":\"%s\",\"refresh_token\":\"test-refresh\"},\"id_token_email\":\"%s\"}",
                       tag, email);
    if (len > 0 && (size_t)len < sizeof(secret.bytes)) secret.len = (u32)len;
    return secret;
}

static bool live_matches(const SwitchEnv *env, const Secret *expected) {
    Secret actual = {0};
    bool found = false;
    return env->read_live(env->ctx, &actual, &found) == ERR_OK && found && actual.len == expected->len &&
        memcmp(actual.bytes, expected->bytes, actual.len) == 0;
}

static void import_and_switch_with_windows_credential_manager(void) {
    WCHAR prefix[96] = L"token-monitor-agy-test-";
    w_cat_uint(prefix, COUNT_OF(prefix), GetCurrentProcessId(), 1);
    w_cat(prefix, COUNT_OF(prefix), L"-");
    w_cat_uint(prefix, COUNT_OF(prefix), GetTickCount(), 1);
    WCHAR live[112], source_prefix[112], target_prefix[112];
    w_copy(live, COUNT_OF(live), prefix);
    w_cat(live, COUNT_OF(live), L":live");
    w_copy(source_prefix, COUNT_OF(source_prefix), prefix);
    w_cat(source_prefix, COUNT_OF(source_prefix), L":legacy:");
    w_copy(target_prefix, COUNT_OF(target_prefix), prefix);
    w_cat(target_prefix, COUNT_OF(target_prefix), L":destination:");

    WinEnv source_win = {live, source_prefix, NULL};
    WinEnv target_win = {live, target_prefix, NULL};
    SwitchEnv source, target;
    cred_env_init(&source, &source_win);
    cred_env_init(&target, &target_win);
    target.blockers = no_blockers;

    WCHAR dir[MAX_PATH], source_path[MAX_PATH], target_path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    w_copy(source_path, MAX_PATH, dir);
    w_cat(source_path, MAX_PATH, L"\\source.json");
    w_copy(target_path, MAX_PATH, dir);
    w_cat(target_path, MAX_PATH, L"\\destination.json");
    Store source_store, target_store;
    Account source_a = {0}, source_b = {0};
    CHECK(store_open(&source_store, source_path) == ERR_OK);
    CHECK(store_open(&target_store, target_path) == ERR_OK);

    Secret a = test_login("a@example.test", "test-a");
    Secret b = test_login("b@example.test", "test-b");
    Secret refreshed = test_login("a@example.test", "test-a-refreshed");
    CHECK(source.write_live(source.ctx, &a) == ERR_OK);
    CHECK(switch_capture(&source, &source_store, L"A", PLAN_PRO, true, &source_a) == ERR_OK);
    CHECK(source.write_live(source.ctx, &b) == ERR_OK);
    CHECK(switch_capture(&source, &source_store, L"B", PLAN_ULTRA, true, &source_b) == ERR_OK);
    CHECK(switch_import_snapshot(&target, &target_store, &source, &source_a) == ERR_OK);
    CHECK(switch_import_snapshot(&target, &target_store, &source, &source_b) == ERR_OK);
    CHECK(switch_import_snapshot(&target, &target_store, &source, &source_a) == ERR_DUPLICATE);
    CHECK(target_store.state.count == 2);

    if (target_store.state.count == 2) {
        SwitchResult result;
        const WCHAR *target_a = target_store.state.accounts[0].id;
        const WCHAR *target_b = target_store.state.accounts[1].id;
        // The first switch also tests the durable backup marker for a previously absent live entry.
        CHECK(target.clear_live(target.ctx) == ERR_OK);
        switch_to(&target, &target_store, target_a, &result);
        CHECK(result.err == ERR_OK && live_matches(&target, &a));
        CHECK(target.write_live(target.ctx, &refreshed) == ERR_OK);
        switch_to(&target, &target_store, target_b, &result);
        CHECK(result.err == ERR_OK && live_matches(&target, &b));
        switch_to(&target, &target_store, target_a, &result);
        CHECK(result.err == ERR_OK && live_matches(&target, &refreshed));

        Secret preserved = {0};
        bool found = false;
        CHECK(source.vault_get(source.ctx, source_a.id, &preserved, &found) == ERR_OK &&
              found && preserved.len == a.len && memcmp(preserved.bytes, a.bytes, a.len) == 0);
        CHECK(target.vault_get(target.ctx, BACKUP_SLOT, &preserved, &found) == ERR_OK && !found);
    }

    // Every credential name created by this test has its own disposable namespace.
    for (int i = 0; i < target_store.state.count; i++) {
        CHECK(target.vault_delete(target.ctx, target_store.state.accounts[i].id) == ERR_OK);
    }
    for (int i = 0; i < source_store.state.count; i++) {
        CHECK(source.vault_delete(source.ctx, source_store.state.accounts[i].id) == ERR_OK);
    }
    CHECK(target.vault_delete(target.ctx, BACKUP_SLOT) == ERR_OK);
    CHECK(target.clear_live(target.ctx) == ERR_OK);
    test_rmdir(dir);
}

void test_cred(void) {
    RUN(import_and_switch_with_windows_credential_manager);
}
