#include "test.h"
#define wWinMain unused_helper_entry_in_tests
#include "../helper.c"
#undef wWinMain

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

static void stop_blockers_handles_scan_consent_and_errors(void) {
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

static void rejects_unknown_commands(void) {
    const char *legacy_req = "{\"command\":\"switch\"}";
    JsonVal req;
    CommandResult res = {0};
    CHECK(json_parse(legacy_req, strlen(legacy_req), &req));
    CHECK(strcmp(run_request(req, &res), "invalid") == 0);
}

void test_helper(void) {
    RUN(stop_blockers_handles_scan_consent_and_errors);
    RUN(rejects_unknown_commands);
}
