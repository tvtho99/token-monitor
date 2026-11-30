#include "test.h"
#include "../cred.h"

static bool linked_email(const void *expected, const WCHAR *email) {
    return same_account(expected, email);
}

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

static void capture_and_switch_with_windows_credential_manager(void) {
    WCHAR prefix[96] = L"token-monitor-agy-test-";
    w_cat_uint(prefix, COUNT_OF(prefix), GetCurrentProcessId(), 1);
    w_cat(prefix, COUNT_OF(prefix), L"-");
    w_cat_uint(prefix, COUNT_OF(prefix), GetTickCount(), 1);
    WCHAR live[112], vault_prefix[112];
    w_copy(live, COUNT_OF(live), prefix);
    w_cat(live, COUNT_OF(live), L":live");
    w_copy(vault_prefix, COUNT_OF(vault_prefix), prefix);
    w_cat(vault_prefix, COUNT_OF(vault_prefix), L":vault:");

    WinEnv win = {live, vault_prefix, NULL};
    SwitchEnv env;
    cred_env_init(&env, &win);
    env.blockers = no_blockers;

    WCHAR dir[MAX_PATH], path[MAX_PATH];
    test_tmpdir(dir, MAX_PATH);
    w_copy(path, MAX_PATH, dir);
    w_cat(path, MAX_PATH, L"\\accounts.json");
    Store store;
    CHECK(store_open(&store, path) == ERR_OK);

    Secret a = test_login("a@example.test", "test-a");
    Secret b = test_login("b@example.test", "test-b");
    Secret refreshed = test_login("a@example.test", "test-a-refreshed");
    CHECK(env.write_live(env.ctx, &a) == ERR_OK);
    CHECK(switch_capture_current(&env, &store, linked_email, L"a@example.test", NULL) == ERR_OK);
    CHECK(env.write_live(env.ctx, &b) == ERR_OK);
    CHECK(switch_capture_current(&env, &store, linked_email, L"b@example.test", NULL) == ERR_OK);
    CHECK(switch_capture_current(&env, &store, linked_email, L"b@example.test", NULL) == ERR_DUPLICATE);
    CHECK(store_open(&store, path) == ERR_OK);
    CHECK(store.state.count == 2);

    if (store.state.count == 2) {
        CHECK(store.state.accounts[0].plan == PLAN_UNKNOWN);
        CHECK(store.state.accounts[1].plan == PLAN_UNKNOWN);
        CHECK_WSTR(store.state.accounts[0].label, L"a@example.test");
        SwitchResult result;
        const WCHAR *saved_a = store.state.accounts[0].id;
        const WCHAR *saved_b = store.state.accounts[1].id;
        // The first switch also tests the durable backup marker for a previously absent live entry.
        CHECK(env.clear_live(env.ctx) == ERR_OK);
        switch_to(&env, &store, saved_a, &result);
        CHECK(result.err == ERR_OK && live_matches(&env, &a));
        CHECK(env.write_live(env.ctx, &refreshed) == ERR_OK);
        switch_to(&env, &store, saved_b, &result);
        CHECK(result.err == ERR_OK && live_matches(&env, &b));
        switch_to(&env, &store, saved_a, &result);
        CHECK(result.err == ERR_OK && live_matches(&env, &refreshed));

        Secret preserved = {0};
        bool found = false;
        CHECK(env.vault_get(env.ctx, BACKUP_SLOT, &preserved, &found) == ERR_OK && !found);
    }

    // Every credential name created by this test has its own disposable namespace.
    for (int i = 0; i < store.state.count; i++) {
        CHECK(env.vault_delete(env.ctx, store.state.accounts[i].id) == ERR_OK);
    }
    CHECK(env.vault_delete(env.ctx, BACKUP_SLOT) == ERR_OK);
    CHECK(env.clear_live(env.ctx) == ERR_OK);
    test_rmdir(dir);
}

void test_cred(void) {
    RUN(capture_and_switch_with_windows_credential_manager);
}
