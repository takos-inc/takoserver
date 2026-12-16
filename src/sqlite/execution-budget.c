/* Optional, connection-local SQLite work limits for the native Node adapter.
 * Build as a loadable extension against sqlite3ext.h. Link no second SQLite.
 * Only the Host's private, direct control statement may change a budget. */
#define _POSIX_C_SOURCE 200809L
#include <sqlite3ext.h>
#include <stdint.h>
#include <time.h>
SQLITE_EXTENSION_INIT1

enum { RUNNING, PROGRESS_LIMIT, CPU_LIMIT, WALL_LIMIT, CLOCK_ERROR };

typedef struct {
    int active;
    int reason;
    sqlite3_int64 calls, max_calls;
    sqlite3_int64 cpu_limit_us, wall_limit_us;
    sqlite3_int64 cpu_start, wall_start;
    sqlite3_int64 cpu_us, wall_us;
} Budget;

static sqlite3_int64 micros(clockid_t clock_id) {
    struct timespec ts;
    if (clock_gettime(clock_id, &ts) != 0) return -1;
    return (sqlite3_int64)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

static int sample(Budget *b) {
    sqlite3_int64 cpu = micros(CLOCK_THREAD_CPUTIME_ID);
    sqlite3_int64 wall = micros(CLOCK_MONOTONIC);
    if (cpu < b->cpu_start || wall < b->wall_start) return CLOCK_ERROR;
    b->cpu_us = cpu - b->cpu_start;
    b->wall_us = wall - b->wall_start;
    if (b->calls >= b->max_calls) return PROGRESS_LIMIT;
    if (b->cpu_us >= b->cpu_limit_us) return CPU_LIMIT;
    if (b->wall_us >= b->wall_limit_us) return WALL_LIMIT;
    return RUNNING;
}

/* No calls back into SQLite from the progress callback. After an interrupt
 * allow only the Host cleanup path to read/reset the latched outcome. */
static int progress(void *state) {
    Budget *b = state;
    if (!b->active || b->reason != RUNNING) return 0;
    b->calls++;
    b->reason = sample(b);
    return b->reason != RUNNING;
}

static void control(sqlite3_context *ctx, int argc, sqlite3_value **args) {
    Budget *b = sqlite3_user_data(ctx);
    if (argc != 3 || sqlite3_value_type(args[0]) != SQLITE_INTEGER ||
        sqlite3_value_type(args[1]) != SQLITE_INTEGER ||
        sqlite3_value_type(args[2]) != SQLITE_INTEGER) goto invalid;
    sqlite3_int64 calls = sqlite3_value_int64(args[0]);
    sqlite3_int64 cpu_ms = sqlite3_value_int64(args[1]);
    sqlite3_int64 wall_ms = sqlite3_value_int64(args[2]);
    /* Short statements can each finish before a progress callback. The Host
     * also checks the clocks between groups without resetting the budget. */
    if (calls == -1 && cpu_ms == 0 && wall_ms == 0 && b->active) {
        if (b->reason == RUNNING) b->reason = sample(b);
        sqlite3_result_int(ctx, b->reason);
        return;
    }
    if (calls == 0 && cpu_ms == 0 && wall_ms == 0 && b->active) {
        b->active = 0;
        int last = sample(b);
        if (last == CLOCK_ERROR || b->reason == RUNNING) b->reason = last;
        char *json = sqlite3_mprintf("[%d,%lld,%lld,%lld]", b->reason,
                                     b->calls, b->cpu_us, b->wall_us);
        if (!json) sqlite3_result_error_nomem(ctx);
        else sqlite3_result_text(ctx, json, -1, sqlite3_free);
        return;
    }
    if (b->active || calls <= 0 || cpu_ms <= 0 || wall_ms <= 0 ||
        calls > INT32_MAX || cpu_ms > INT32_MAX || wall_ms > INT32_MAX) goto invalid;
    *b = (Budget){ .max_calls = calls, .cpu_limit_us = cpu_ms * 1000,
                   .wall_limit_us = wall_ms * 1000,
                   .cpu_start = micros(CLOCK_THREAD_CPUTIME_ID),
                   .wall_start = micros(CLOCK_MONOTONIC) };
    if (b->cpu_start < 0 || b->wall_start < 0) goto invalid;
    b->active = 1;
    sqlite3_result_int(ctx, 1);
    return;
invalid:
    sqlite3_result_error(ctx, "SQLite execution budget unavailable", -1);
}

int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    (void)error;
    SQLITE_EXTENSION_INIT2(api);
    Budget *b = sqlite3_malloc64(sizeof *b);
    if (!b) return SQLITE_NOMEM;
    *b = (Budget){0};
    int rc = sqlite3_create_function_v2(db, "_takos_execution_budget", 3,
        SQLITE_UTF8 | SQLITE_DIRECTONLY, b, control, NULL, NULL, sqlite3_free);
    /* On registration failure SQLite owns and releases the allocation. */
    if (rc == SQLITE_OK) sqlite3_progress_handler(db, 1000, progress, b);
    return rc;
}
