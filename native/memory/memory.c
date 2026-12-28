/* GLORIFIER local durable memory: SQLite records, not agent authorization. */
#define _POSIX_C_SOURCE 200809L
#include <sqlite3.h>
#include <errno.h>
#include <stdio.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_SCOPE 128
#define MAX_KEY 255
#define MAX_VALUE 65536
#define MAX_SOURCE 1024

/* Reject malformed UTF-8, overlong forms, surrogates, and >U+10FFFF. */
static size_t utf8_width(const unsigned char *p) {
    unsigned char c = p[0];
    size_t n, i;
    if (c < 0x80) return 1;
    if (c >= 0xC2 && c <= 0xDF) n = 2;
    else if (c >= 0xE0 && c <= 0xEF) n = 3;
    else if (c >= 0xF0 && c <= 0xF4) n = 4;
    else return 0;
    for (i = 1; i < n; ++i) {
        if (p[i] < 0x80 || p[i] > 0xBF) return 0;
    }
    if ((c == 0xE0 && p[1] < 0xA0) || (c == 0xED && p[1] > 0x9F) ||
        (c == 0xF0 && p[1] < 0x90) || (c == 0xF4 && p[1] > 0x8F)) return 0;
    return n;
}

static int valid(const char *s, size_t max) {
    const unsigned char *p = (const unsigned char *)s;
    size_t n = s ? strlen(s) : 0, width;
    if (n == 0 || n > max) return 0;
    while (*p) {
        width = utf8_width(p);
        if (!width) return 0;
        p += width;
    }
    return 1;
}

static void json_string(const unsigned char *s) {
    const unsigned char *p = s ? s : (const unsigned char *)"";
    putchar('"');
    while (*p) {
        if (*p < 0x80) {
            switch (*p) {
                case '"': fputs("\\\"", stdout); break;
                case '\\': fputs("\\\\", stdout); break;
                case '\n': fputs("\\n", stdout); break;
                case '\r': fputs("\\r", stdout); break;
                case '\t': fputs("\\t", stdout); break;
                default:
                    if (*p < 0x20) printf("\\u%04x", (unsigned)*p);
                    else putchar(*p);
            }
            ++p;
        } else {
            size_t width = utf8_width(p);
            if (width) { fwrite(p, 1, width, stdout); p += width; }
            else { fputs("\\ufffd", stdout); ++p; }
        }
    }
    putchar('"');
}

static int sql(sqlite3 *db, const char *statement) {
    char *error = NULL;
    int rc = sqlite3_exec(db, statement, NULL, NULL, &error);
    if (rc != SQLITE_OK) {
        fprintf(stderr, "SQLite: %s\n", error ? error : sqlite3_errmsg(db));
        sqlite3_free(error);
        return 1;
    }
    return 0;
}

static int database_open(const char *path, sqlite3 **out) {
    sqlite3_stmt *stmt = NULL;
    int version = 0;
    /* Database, journal, and WAL sidecars are private when newly created. */
    umask(0077);
    if (sqlite3_open_v2(path, out, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL) != SQLITE_OK) {
        fprintf(stderr, "Cannot open memory database: %s\n", sqlite3_errmsg(*out));
        return 1;
    }
    sqlite3_busy_timeout(*out, 5000);
    if (sqlite3_prepare_v2(*out, "PRAGMA user_version", -1, &stmt, NULL) != SQLITE_OK) return 1;
    if (sqlite3_step(stmt) == SQLITE_ROW) version = sqlite3_column_int(stmt, 0);
    sqlite3_finalize(stmt);
    if (version > 1) {
        fprintf(stderr, "Refusing unsupported newer memory schema %d\n", version);
        return 1;
    }
    if (sql(*out, "PRAGMA journal_mode=WAL") || sql(*out, "PRAGMA synchronous=FULL")) return 1;
    if (sql(*out, "BEGIN IMMEDIATE")) return 1;
    if (sql(*out,
       "CREATE TABLE IF NOT EXISTS memory_v1 ("
       "scope TEXT NOT NULL CHECK(length(scope) BETWEEN 1 AND 128),"
       "memory_key TEXT NOT NULL CHECK(length(memory_key) BETWEEN 1 AND 255),"
       "value TEXT NOT NULL CHECK(length(value) BETWEEN 1 AND 65536),"
       "source TEXT NOT NULL CHECK(length(source) BETWEEN 1 AND 1024),"
       "created_at TEXT NOT NULL, updated_at TEXT NOT NULL,"
       "PRIMARY KEY(scope,memory_key)) WITHOUT ROWID") ||
        sql(*out, "PRAGMA user_version=1") || sql(*out, "COMMIT")) {
        sql(*out, "ROLLBACK");
        return 1;
    }
    return 0;
}

static int prepare(sqlite3 *db, sqlite3_stmt **stmt, const char *query) {
    if (sqlite3_prepare_v2(db, query, -1, stmt, NULL) == SQLITE_OK) return 0;
    fprintf(stderr, "SQLite prepare failed: %s\n", sqlite3_errmsg(db));
    return 1;
}

static void bind_text(sqlite3_stmt *stmt, int index, const char *s) {
    sqlite3_bind_text(stmt, index, s, -1, SQLITE_TRANSIENT);
}

static void emit_record(sqlite3_stmt *stmt) {
    static const char *fields[] = {"scope", "key", "value", "source", "created_at", "updated_at"};
    size_t i;
    putchar('{');
    for (i = 0; i < 6; ++i) {
        if (i) putchar(',');
        json_string((const unsigned char *)fields[i]);
        putchar(':');
        json_string(sqlite3_column_text(stmt, (int)i));
    }
    puts("}");
}

static int put(sqlite3 *db, const char *scope, const char *key, const char *value, const char *source) {
    sqlite3_stmt *stmt = NULL;
    int rc;
    if (!valid(scope, MAX_SCOPE) || !valid(key, MAX_KEY) ||
        !valid(value, MAX_VALUE) || !valid(source, MAX_SOURCE)) {
        fputs("Invalid or oversized memory field\n", stderr);
        return 2;
    }
    if (prepare(db, &stmt,
        "INSERT INTO memory_v1(scope,memory_key,value,source,created_at,updated_at) "
        "VALUES(?1,?2,?3,?4,strftime('%Y-%m-%dT%H:%M:%fZ','now'),"
        "strftime('%Y-%m-%dT%H:%M:%fZ','now')) "
        "ON CONFLICT(scope,memory_key) DO UPDATE SET value=excluded.value,"
        "source=excluded.source,updated_at=excluded.updated_at")) return 1;
    bind_text(stmt, 1, scope); bind_text(stmt, 2, key);
    bind_text(stmt, 3, value); bind_text(stmt, 4, source);
    rc = sqlite3_step(stmt);
    if (rc != SQLITE_DONE) fprintf(stderr, "Write failed: %s\n", sqlite3_errmsg(db));
    sqlite3_finalize(stmt);
    if (rc != SQLITE_DONE) return 1;
    puts("saved");
    return 0;
}

static int get(sqlite3 *db, const char *scope, const char *key) {
    sqlite3_stmt *stmt = NULL;
    int rc;
    if (!valid(scope, MAX_SCOPE) || !valid(key, MAX_KEY)) return 2;
    if (prepare(db, &stmt,
        "SELECT scope,memory_key,value,source,created_at,updated_at "
        "FROM memory_v1 WHERE scope=?1 AND memory_key=?2")) return 1;
    bind_text(stmt, 1, scope); bind_text(stmt, 2, key);
    rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) emit_record(stmt);
    else if (rc != SQLITE_DONE) fprintf(stderr, "Read failed: %s\n", sqlite3_errmsg(db));
    sqlite3_finalize(stmt);
    return rc == SQLITE_ROW ? 0 : rc == SQLITE_DONE ? 3 : 1;
}

static int list(sqlite3 *db, const char *scope) {
    sqlite3_stmt *stmt = NULL;
    int rc, first = 1;
    if (!valid(scope, MAX_SCOPE)) return 2;
    if (prepare(db, &stmt,
        "SELECT memory_key,source,updated_at FROM memory_v1 "
        "WHERE scope=?1 ORDER BY memory_key LIMIT 1000")) return 1;
    bind_text(stmt, 1, scope);
    putchar('[');
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        if (!first) putchar(',');
        first = 0;
        fputs("{\"key\":", stdout); json_string(sqlite3_column_text(stmt, 0));
        fputs(",\"source\":", stdout); json_string(sqlite3_column_text(stmt, 1));
        fputs(",\"updated_at\":", stdout); json_string(sqlite3_column_text(stmt, 2));
        putchar('}');
    }
    puts("]");
    if (rc != SQLITE_DONE) fprintf(stderr, "List failed: %s\n", sqlite3_errmsg(db));
    sqlite3_finalize(stmt);
    return rc == SQLITE_DONE ? 0 : 1;
}

static int remove_key(sqlite3 *db, const char *scope, const char *key) {
    sqlite3_stmt *stmt = NULL;
    int rc;
    if (!valid(scope, MAX_SCOPE) || !valid(key, MAX_KEY)) return 2;
    if (prepare(db, &stmt, "DELETE FROM memory_v1 WHERE scope=?1 AND memory_key=?2")) return 1;
    bind_text(stmt, 1, scope); bind_text(stmt, 2, key);
    rc = sqlite3_step(stmt);
    if (rc != SQLITE_DONE) fprintf(stderr, "Delete failed: %s\n", sqlite3_errmsg(db));
    sqlite3_finalize(stmt);
    if (rc != SQLITE_DONE) return 1;
    puts("deleted");
    return 0;
}

static int integrity(sqlite3 *db) {
    sqlite3_stmt *stmt = NULL;
    int rc, ok = 0;
    if (prepare(db, &stmt, "PRAGMA quick_check")) return 1;
    rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) {
        const unsigned char *value = sqlite3_column_text(stmt, 0);
        if (value) { puts((const char *)value); ok = strcmp((const char *)value, "ok") == 0; }
    }
    sqlite3_finalize(stmt);
    return ok ? 0 : 1;
}

static int seed_record(sqlite3 *db, const char *key, const char *value) {
    sqlite3_stmt *stmt = NULL;
    int rc;
    if (prepare(db, &stmt,
        "INSERT OR IGNORE INTO memory_v1(scope,memory_key,value,source,created_at,updated_at) "
        "VALUES('glorifier',?1,?2,'README.md',"
        "strftime('%Y-%m-%dT%H:%M:%fZ','now'),"
        "strftime('%Y-%m-%dT%H:%M:%fZ','now'))")) return 1;
    bind_text(stmt, 1, key); bind_text(stmt, 2, value);
    rc = sqlite3_step(stmt);
    sqlite3_finalize(stmt);
    return rc == SQLITE_DONE ? 0 : 1;
}

/* Records only canonical public project descriptions. Never imports credentials. */
static int seed(sqlite3 *db) {
    if (sql(db, "BEGIN IMMEDIATE")) return 1;
    if (seed_record(db, "identity", "The governed intelligence layer for AI-powered businesses.") ||
        seed_record(db, "architecture", "Provider-neutral AI orchestration for models, agents, tools, data, and compute.") ||
        seed_record(db, "governance", "Identity, authority, policy, evidence, and human approval remain explicit.") ||
        sql(db, "COMMIT")) {
        sql(db, "ROLLBACK");
        return 1;
    }
    puts("seeded");
    return 0;
}

/* Build into an unguessable private staging file, then link it into place.
 * link() atomically fails when destination already exists: no TOCTOU window
 * between an access() pre-check and SQLite opening a caller-provided path.
 * Incomplete backup files are removed on every error path. */
static int backup(sqlite3 *db, const char *destination) {
    sqlite3 *copy = NULL;
    sqlite3_backup *handle = NULL;
    char *staging;
    size_t len;
    int fd, rc, close_rc;
    if (!valid(destination, 4096)) {
        fputs("Backup path missing or invalid\n", stderr);
        return 1;
    }
    len = strlen(destination);
    staging = malloc(len + sizeof(".tmpXXXXXX"));
    if (!staging) { fputs("Backup allocation failed\n", stderr); return 1; }
    snprintf(staging, len + sizeof(".tmpXXXXXX"), "%s.tmpXXXXXX", destination);
    fd = mkstemp(staging);
    if (fd < 0) {
        perror("Cannot create private backup staging file");
        free(staging);
        return 1;
    }
    if (close(fd) != 0) {
        perror("Cannot close backup staging file");
        unlink(staging);
        free(staging);
        return 1;
    }
    rc = sqlite3_open_v2(staging, &copy, SQLITE_OPEN_READWRITE, NULL);
    if (rc != SQLITE_OK) {
        fprintf(stderr, "Cannot open backup: %s\n", copy ? sqlite3_errmsg(copy) : "unknown");
        if (copy) sqlite3_close(copy);
        unlink(staging);
        free(staging);
        return 1;
    }
    handle = sqlite3_backup_init(copy, "main", db, "main");
    if (!handle) {
        fprintf(stderr, "Backup init failed: %s\n", sqlite3_errmsg(copy));
        sqlite3_close(copy);
        unlink(staging);
        free(staging);
        return 1;
    }
    rc = sqlite3_backup_step(handle, -1);
    if (sqlite3_backup_finish(handle) != SQLITE_OK) rc = SQLITE_ERROR;
    close_rc = sqlite3_close(copy);
    if (rc != SQLITE_DONE || close_rc != SQLITE_OK) {
        fputs("Backup failed\n", stderr);
        unlink(staging);
        free(staging);
        return 1;
    }
    /* Fail closed without ever replacing an existing file (including symlinks). */
    rc = link(staging, destination);
    if (unlink(staging) != 0) {
        perror("Cannot remove backup staging file");
        free(staging);
        return 1;
    }
    free(staging);
    if (rc != 0) {
        perror("Backup destination exists or cannot be created");
        return 1;
    }
    puts("backed up");
    return 0;
}

/* ---- Explicit bounded import of canonical glorifier-memory-v1 JSONL ----
 * Import maps one reviewed (scope, tenant, subject, category) context into the
 * native baseline table. It never overwrites a row: byte-identical rows are
 * an idempotent no-op and any difference is a conflict that rolls back the
 * whole batch. Nothing is synchronized automatically. */
#define IMPORT_MAX_RECORDS 1000
#define IMPORT_MAX_LINE 16384 /* bytes, including the line feed */
#define IMPORT_MAX_INPUT (16L * 1024 * 1024)

enum {
    F_TENANT = 0, F_SUBJECT, F_KEY, F_CATEGORY, F_CONTENT,
    F_SOURCE, F_STATUS, F_VERSION, F_CREATED, F_UPDATED, F_COUNT
};

typedef struct {
    char tenant[129];
    char subject[129];
    char memory_key[129];
    char category[16];
    char content[8193];
    char source_ref[1025];
    char status[16];
    char created_at[25];
    char updated_at[25];
    long long version;
    int line_no;
} ImportRecord;

static int is_digit(unsigned char c) { return c >= '0' && c <= '9'; }

static int all_digits(const char *s, size_t n) {
    size_t i;
    for (i = 0; i < n; ++i) if (!is_digit((unsigned char)s[i])) return 0;
    return 1;
}

static int two_digits(const char *s) {
    return ((s[0] - '0') * 10) + (s[1] - '0');
}

static int valid_identifier(const char *s) {
    size_t i, n;
    if (!s) return 0;
    n = strlen(s);
    if (n < 1 || n > 128) return 0;
    if (!((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z') ||
          (s[0] >= '0' && s[0] <= '9'))) return 0;
    for (i = 1; i < n; ++i) {
        char c = s[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '_' || c == '.' || c == ':' || c == '-')) return 0;
    }
    return 1;
}

/* Code points that both str.strip() in Python and trim() in JavaScript remove. */
static int blank_everywhere(unsigned long cp) {
    return (cp >= 0x09 && cp <= 0x0D) || cp == 0x20 || cp == 0xA0 || cp == 0x1680 ||
        (cp >= 0x2000 && cp <= 0x200A) || cp == 0x2028 || cp == 0x2029 ||
        cp == 0x202F || cp == 0x205F || cp == 0x3000;
}

/* Text must stay non-blank under both rules, as in the Rust reader. Python also
 * strips U+001C-U+001F and U+0085; JavaScript also trims U+FEFF. */
static int has_visible_text(const char *s) {
    static const unsigned char lead_mask[] = {0, 0x7F, 0x1F, 0x0F, 0x07};
    const unsigned char *p = (const unsigned char *)s;
    int python = 0, javascript = 0;
    while (*p) {
        size_t width = utf8_width(p), i;
        unsigned long cp;
        if (!width) return 0;
        cp = (unsigned long)(p[0] & lead_mask[width]);
        for (i = 1; i < width; ++i) cp = (cp << 6) | (unsigned long)(p[i] & 0x3F);
        p += width;
        if (blank_everywhere(cp)) continue;
        if (cp != 0x85 && !(cp >= 0x1C && cp <= 0x1F)) python = 1;
        if (cp != 0xFEFF) javascript = 1;
        if (python && javascript) return 1;
    }
    return 0;
}

/* Canonical UTC timestamp YYYY-MM-DDTHH:MM:SS.mmmZ, year 0001-9999. */
static int valid_timestamp(const char *s) {
    static const int days_in_month[] = {31,28,31,30,31,30,31,31,30,31,30,31};
    int year, month, day, days;
    if (!s || strlen(s) != 24) return 0;
    if (s[4] != '-' || s[7] != '-' || s[10] != 'T' || s[13] != ':' ||
        s[16] != ':' || s[19] != '.' || s[23] != 'Z') return 0;
    if (!all_digits(s, 4) || !all_digits(s + 5, 2) || !all_digits(s + 8, 2) ||
        !all_digits(s + 11, 2) || !all_digits(s + 14, 2) || !all_digits(s + 17, 2) ||
        !all_digits(s + 20, 3)) return 0;
    year = ((s[0] - '0') * 1000) + ((s[1] - '0') * 100) + ((s[2] - '0') * 10) + (s[3] - '0');
    month = two_digits(s + 5);
    day = two_digits(s + 8);
    if (year < 1 || month < 1 || month > 12) return 0;
    days = days_in_month[month - 1];
    if (month == 2 && ((year % 4 == 0 && year % 100 != 0) || year % 400 == 0)) days = 29;
    if (day < 1 || day > days) return 0;
    if (two_digits(s + 11) > 23 || two_digits(s + 14) > 59 || two_digits(s + 17) > 59) return 0;
    return 1;
}

typedef struct {
    const unsigned char *p;
    const unsigned char *end;
} JsonCursor;

static void skip_ws(JsonCursor *c) {
    while (c->p < c->end && (*c->p == ' ' || *c->p == '\t' || *c->p == '\n' || *c->p == '\r')) ++c->p;
}

static int hex_value(unsigned char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int encode_codepoint(unsigned long cp, char *out, size_t outsz, size_t *len) {
    unsigned char buf[4];
    size_t n;
    if (cp == 0 || cp > 0x10FFFFUL || (cp >= 0xD800UL && cp <= 0xDFFFUL)) return 0;
    if (cp < 0x80UL) { buf[0] = (unsigned char)cp; n = 1; }
    else if (cp < 0x800UL) {
        buf[0] = (unsigned char)(0xC0UL | (cp >> 6));
        buf[1] = (unsigned char)(0x80UL | (cp & 0x3FUL)); n = 2;
    } else if (cp < 0x10000UL) {
        buf[0] = (unsigned char)(0xE0UL | (cp >> 12));
        buf[1] = (unsigned char)(0x80UL | ((cp >> 6) & 0x3FUL));
        buf[2] = (unsigned char)(0x80UL | (cp & 0x3FUL)); n = 3;
    } else {
        buf[0] = (unsigned char)(0xF0UL | (cp >> 18));
        buf[1] = (unsigned char)(0x80UL | ((cp >> 12) & 0x3FUL));
        buf[2] = (unsigned char)(0x80UL | ((cp >> 6) & 0x3FUL));
        buf[3] = (unsigned char)(0x80UL | (cp & 0x3FUL)); n = 4;
    }
    if (*len + n >= outsz) return 0;
    memcpy(out + *len, buf, n);
    *len += n;
    return 1;
}

static int parse_json_string(JsonCursor *c, char *out, size_t outsz) {
    size_t len = 0;
    if (c->p >= c->end || *c->p != '"') return 0;
    ++c->p;
    while (c->p < c->end) {
        unsigned char ch = *c->p;
        if (ch == '"') { ++c->p; out[len] = '\0'; return 1; }
        if (ch < 0x20) return 0;
        if (ch == '\\') {
            unsigned char esc;
            ++c->p;
            if (c->p >= c->end) return 0;
            esc = *c->p++;
            switch (esc) {
                case '"': ch = '"'; break;
                case '\\': ch = '\\'; break;
                case '/': ch = '/'; break;
                case 'b': ch = '\b'; break;
                case 'f': ch = '\f'; break;
                case 'n': ch = '\n'; break;
                case 'r': ch = '\r'; break;
                case 't': ch = '\t'; break;
                case 'u': {
                    unsigned long cp = 0, low = 0;
                    int i, h;
                    if (c->end - c->p < 4) return 0;
                    for (i = 0; i < 4; ++i) {
                        h = hex_value(c->p[i]);
                        if (h < 0) return 0;
                        cp = (cp << 4) | (unsigned long)h;
                    }
                    c->p += 4;
                    if (cp >= 0xD800UL && cp <= 0xDBFFUL) {
                        if (c->end - c->p < 6 || c->p[0] != '\\' || c->p[1] != 'u') return 0;
                        for (i = 0; i < 4; ++i) {
                            h = hex_value(c->p[2 + i]);
                            if (h < 0) return 0;
                            low = (low << 4) | (unsigned long)h;
                        }
                        c->p += 6;
                        if (low < 0xDC00UL || low > 0xDFFFUL) return 0;
                        cp = 0x10000UL + ((cp - 0xD800UL) << 10) + (low - 0xDC00UL);
                    } else if (cp >= 0xDC00UL && cp <= 0xDFFFUL) {
                        return 0;
                    }
                    if (!encode_codepoint(cp, out, outsz, &len)) return 0;
                    continue;
                }
                default: return 0;
            }
            if (len + 1 >= outsz) return 0;
            out[len++] = (char)ch;
            continue;
        }
        if (ch < 0x80) {
            if (len + 1 >= outsz) return 0;
            out[len++] = (char)ch;
            ++c->p;
        } else {
            size_t width = utf8_width(c->p);
            if (!width || (size_t)(c->end - c->p) < width) return 0;
            if (len + width >= outsz) return 0;
            memcpy(out + len, c->p, width);
            len += width;
            c->p += width;
        }
    }
    return 0;
}

/* Accept JSON numbers whose value is an integer in the safe range, whatever
 * their length: the line itself is bounded and NUL-terminated by the loader. */
static int parse_json_integer(JsonCursor *c, long long *out) {
    const char *start = (const char *)c->p;
    char *endp;
    double value;
    long long integer;
    if (c->p < c->end && *c->p == '-') ++c->p;
    if (c->p >= c->end || !is_digit(*c->p)) return 0;
    if (*c->p == '0') ++c->p;
    else while (c->p < c->end && is_digit(*c->p)) ++c->p;
    if (c->p < c->end && *c->p == '.') {
        ++c->p;
        if (c->p >= c->end || !is_digit(*c->p)) return 0;
        while (c->p < c->end && is_digit(*c->p)) ++c->p;
    }
    if (c->p < c->end && (*c->p == 'e' || *c->p == 'E')) {
        ++c->p;
        if (c->p < c->end && (*c->p == '+' || *c->p == '-')) ++c->p;
        if (c->p >= c->end || !is_digit(*c->p)) return 0;
        while (c->p < c->end && is_digit(*c->p)) ++c->p;
    }
    /* strtod() must stop exactly where the JSON grammar did (it also reads 0x1). */
    value = strtod(start, &endp);
    if ((const unsigned char *)endp != c->p) return 0;
    if (!(value >= 1.0 && value <= 9007199254740991.0)) return 0;
    integer = (long long)value;
    if ((double)integer != value) return 0;
    *out = integer;
    return 1;
}

static int field_index(const char *name) {
    static const char *names[F_COUNT] = {
        "tenantId", "subjectId", "memoryKey", "category", "content",
        "sourceRef", "status", "version", "createdAt", "updatedAt"
    };
    int i;
    for (i = 0; i < F_COUNT; ++i) if (strcmp(name, names[i]) == 0) return i;
    return -1;
}

static int parse_record_line(const char *line, size_t length, ImportRecord *rec) {
    JsonCursor c;
    unsigned mask = 0;
    char name[32];
    c.p = (const unsigned char *)line;
    c.end = c.p + length;
    skip_ws(&c);
    if (c.p >= c.end || *c.p != '{') return 0;
    ++c.p;
    skip_ws(&c);
    if (c.p < c.end && *c.p == '}') return 0; /* empty object lacks fields */
    for (;;) {
        int index;
        char *target = NULL;
        size_t limit = 0;
        skip_ws(&c);
        if (!parse_json_string(&c, name, sizeof name)) return 0;
        index = field_index(name);
        if (index < 0 || (mask & (1u << index))) return 0;
        mask |= 1u << index;
        skip_ws(&c);
        if (c.p >= c.end || *c.p != ':') return 0;
        ++c.p;
        skip_ws(&c);
        switch (index) {
            case F_TENANT: target = rec->tenant; limit = sizeof rec->tenant; break;
            case F_SUBJECT: target = rec->subject; limit = sizeof rec->subject; break;
            case F_KEY: target = rec->memory_key; limit = sizeof rec->memory_key; break;
            case F_CATEGORY: target = rec->category; limit = sizeof rec->category; break;
            case F_CONTENT: target = rec->content; limit = sizeof rec->content; break;
            case F_SOURCE: target = rec->source_ref; limit = sizeof rec->source_ref; break;
            case F_STATUS: target = rec->status; limit = sizeof rec->status; break;
            case F_VERSION:
                if (!parse_json_integer(&c, &rec->version)) return 0;
                break;
            case F_CREATED: target = rec->created_at; limit = sizeof rec->created_at; break;
            case F_UPDATED: target = rec->updated_at; limit = sizeof rec->updated_at; break;
            default: return 0;
        }
        if (target && !parse_json_string(&c, target, limit)) return 0;
        skip_ws(&c);
        if (c.p >= c.end) return 0;
        if (*c.p == ',') { ++c.p; continue; }
        if (*c.p == '}') { ++c.p; break; }
        return 0;
    }
    skip_ws(&c);
    if (c.p != c.end) return 0;
    return mask == ((1u << F_COUNT) - 1u);
}

static int validate_import_record(const ImportRecord *rec, const char *tenant,
                                  const char *subject, const char *category) {
    if (!valid_identifier(rec->tenant) || !valid_identifier(rec->subject) ||
        !valid_identifier(rec->memory_key)) return 0;
    if (strcmp(rec->tenant, tenant) != 0 || strcmp(rec->subject, subject) != 0 ||
        strcmp(rec->category, category) != 0) return 0;
    if (!has_visible_text(rec->content) || !valid(rec->content, 8192)) return 0;
    if (!has_visible_text(rec->source_ref) || !valid(rec->source_ref, 1024)) return 0;
    if (strcmp(rec->status, "NOT VERIFIED") != 0) return 0;
    if (rec->version != 1) return 0; /* native baseline has no revision history */
    if (!valid_timestamp(rec->created_at) || !valid_timestamp(rec->updated_at)) return 0;
    return 1;
}

static int import_record_key_cmp(const void *left, const void *right) {
    const ImportRecord *a = *(const ImportRecord * const *)left;
    const ImportRecord *b = *(const ImportRecord * const *)right;
    return strcmp(a->memory_key, b->memory_key);
}

static int load_import_file(const char *file, const char *tenant, const char *subject,
                            const char *category, ImportRecord **out_records,
                            ImportRecord ***out_sorted, size_t *out_count) {
    FILE *stream;
    char *line;
    ImportRecord *records;
    ImportRecord **sorted;
    size_t count = 0, capacity = IMPORT_MAX_RECORDS;
    long total = 0;
    int line_no = 0;
    stream = fopen(file, "rb");
    if (!stream) { fputs("Cannot open import file\n", stderr); return 1; }
    line = malloc(IMPORT_MAX_LINE + 2);
    if (!line) { fclose(stream); fputs("Import allocation failed\n", stderr); return 1; }
    records = calloc(IMPORT_MAX_RECORDS, sizeof *records);
    if (!records) {
        fputs("Import allocation failed\n", stderr);
        free(line); fclose(stream); return 1;
    }
    for (;;) {
        size_t n = 0;
        int c, eof = 0, blank = 1;
        size_t i;
        for (;;) {
            c = fgetc(stream);
            if (c == EOF) { eof = 1; break; }
            if (++total > IMPORT_MAX_INPUT) {
                fputs("Import rejected: exceeds 16 MiB\n", stderr);
                free(records); free(line); fclose(stream); return 2;
            }
            if (c == '\n' && n < IMPORT_MAX_LINE) break;
            if (c == 0) {
                fputs("Import rejected: NUL byte in input\n", stderr);
                free(records); free(line); fclose(stream); return 2;
            }
            if (n >= IMPORT_MAX_LINE) {
                fputs("Import rejected: line exceeds 16 KiB\n", stderr);
                free(records); free(line); fclose(stream); return 2;
            }
            line[n++] = (char)c;
        }
        if (eof && n == 0) break;
        ++line_no;
        line[n] = '\0';
        for (i = 0; i < n; ++i) {
            unsigned char ch = (unsigned char)line[i];
            if (ch != ' ' && ch != '\t' && ch != '\r') { blank = 0; break; }
        }
        if (!blank) {
            if (count >= capacity) {
                fputs("Import rejected: exceeds 1000 records\n", stderr);
                free(records); free(line); fclose(stream); return 2;
            }
            if (!parse_record_line(line, n, &records[count]) ||
                !validate_import_record(&records[count], tenant, subject, category)) {
                fprintf(stderr, "Import rejected: invalid memory-v1 record at line %d\n", line_no);
                free(records); free(line); fclose(stream); return 2;
            }
            records[count].line_no = line_no;
            ++count;
        }
        if (eof) break;
    }
    if (ferror(stream)) {
        fputs("Import read failed\n", stderr);
        free(records); free(line); fclose(stream); return 1;
    }
    free(line);
    fclose(stream);
    sorted = calloc(count ? count : 1, sizeof *sorted);
    if (!sorted) {
        fputs("Import allocation failed\n", stderr);
        free(records); return 1;
    }
    for (size_t i = 0; i < count; ++i) sorted[i] = &records[i];
    if (count > 1) qsort(sorted, count, sizeof *sorted, import_record_key_cmp);
    for (size_t i = 1; i < count; ++i) {
        if (strcmp(sorted[i]->memory_key, sorted[i - 1]->memory_key) == 0) {
            fprintf(stderr, "Import rejected: duplicate memoryKey at lines %d and %d\n",
                    sorted[i - 1]->line_no, sorted[i]->line_no);
            free(sorted); free(records); return 2;
        }
    }
    *out_records = records;
    *out_sorted = sorted;
    *out_count = count;
    return 0;
}

static int dry_run_schema_check(sqlite3 *db, int *empty) {
    sqlite3_stmt *stmt = NULL;
    int version = 0, rc;
    *empty = 0;
    if (prepare(db, &stmt, "PRAGMA user_version")) return 1;
    rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) version = sqlite3_column_int(stmt, 0);
    sqlite3_finalize(stmt);
    if (rc != SQLITE_ROW && rc != SQLITE_DONE) { fputs("Cannot read memory schema version\n", stderr); return 1; }
    if (version > 1) { fputs("Refusing unsupported newer memory schema\n", stderr); return 1; }
    if (prepare(db, &stmt, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_v1'")) return 1;
    rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) { sqlite3_finalize(stmt); return 0; }
    sqlite3_finalize(stmt);
    if (rc != SQLITE_DONE) { fputs("Cannot inspect memory schema\n", stderr); return 1; }
    if (version != 0) { fputs("Memory schema missing expected table\n", stderr); return 1; }
    *empty = 1;
    return 0;
}

static int import_command(const char *database, const char *scope, const char *tenant,
                          const char *subject, const char *category, const char *file,
                          int dry_run) {
    static const char *categories[] = {"identity", "fact", "decision", "episode"};
    static const char *existing_sql = "SELECT value,source,created_at,updated_at "
        "FROM memory_v1 WHERE scope=?1 AND memory_key=?2";
    static const char *insert_sql = "INSERT INTO memory_v1"
        "(scope,memory_key,value,source,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6)";
    ImportRecord *records = NULL;
    ImportRecord **sorted = NULL;
    size_t count = 0, inserted = 0, unchanged = 0;
    sqlite3 *db = NULL;
    sqlite3_stmt *existing = NULL, *insert = NULL;
    int category_ok = 0, started = 0, rc = 1;
    int empty = 0;
    int i;
    if (!valid_identifier(tenant) || !valid_identifier(subject) || !valid(scope, MAX_SCOPE)) {
        fputs("Invalid import scope, tenant or subject\n", stderr);
        return 2;
    }
    for (i = 0; i < 4; ++i) if (strcmp(category, categories[i]) == 0) category_ok = 1;
    if (!category_ok) { fputs("Invalid import category\n", stderr); return 2; }
    if (!valid(database, 4096)) { fputs("Invalid database path\n", stderr); return 2; }

    rc = load_import_file(file, tenant, subject, category, &records, &sorted, &count);
    if (rc != 0) return rc;
    if (count == 0) {
        printf("{\"dry_run\":%s,\"validated\":0,\"would_insert\":0,\"inserted\":0,\"already_present\":0}\n",
               dry_run ? "true" : "false");
        free(sorted); free(records);
        return 0;
    }
    if (dry_run) {
        struct stat info;
        if (stat(database, &info) == 0) {
            if (sqlite3_open_v2(database, &db, SQLITE_OPEN_READONLY, NULL) != SQLITE_OK) {
                fputs("Cannot open memory database read-only\n", stderr);
                goto done;
            }
            sqlite3_busy_timeout(db, 5000);
            if (dry_run_schema_check(db, &empty)) goto done;
            if (empty) {
                sqlite3_close(db);
                db = NULL;
            }
        } else if (errno != ENOENT) {
            fputs("Cannot access memory database\n", stderr);
            goto done;
        }
    } else {
        if (database_open(database, &db)) goto done;
        if (sql(db, "BEGIN IMMEDIATE")) goto done;
        started = 1;
    }
    if (db) {
        if (prepare(db, &existing, existing_sql)) goto done;
        if (!dry_run && prepare(db, &insert, insert_sql)) goto done;
        for (size_t idx = 0; idx < count; ++idx) {
            const ImportRecord *rec = sorted[idx];
            int step_rc, exists = 0, identical = 0;
            sqlite3_reset(existing);
            sqlite3_clear_bindings(existing);
            bind_text(existing, 1, scope);
            bind_text(existing, 2, rec->memory_key);
            step_rc = sqlite3_step(existing);
            if (step_rc == SQLITE_ROW) {
                const unsigned char *v = sqlite3_column_text(existing, 0);
                const unsigned char *s = sqlite3_column_text(existing, 1);
                const unsigned char *c = sqlite3_column_text(existing, 2);
                const unsigned char *u = sqlite3_column_text(existing, 3);
                exists = 1;
                identical = v && s && c && u &&
                    strcmp((const char *)v, rec->content) == 0 &&
                    strcmp((const char *)s, rec->source_ref) == 0 &&
                    strcmp((const char *)c, rec->created_at) == 0 &&
                    strcmp((const char *)u, rec->updated_at) == 0;
            } else if (step_rc != SQLITE_DONE) {
                fputs("Import lookup failed\n", stderr);
                goto done;
            }
            sqlite3_reset(existing);
            if (exists) {
                if (!identical) {
                    fprintf(stderr, "Import rejected: conflict with existing record at line %d\n",
                            rec->line_no);
                    rc = 2;
                    goto done;
                }
                ++unchanged;
            } else if (dry_run) {
                ++inserted;
            } else {
                sqlite3_reset(insert);
                sqlite3_clear_bindings(insert);
                bind_text(insert, 1, scope);
                bind_text(insert, 2, rec->memory_key);
                bind_text(insert, 3, rec->content);
                bind_text(insert, 4, rec->source_ref);
                bind_text(insert, 5, rec->created_at);
                bind_text(insert, 6, rec->updated_at);
                step_rc = sqlite3_step(insert);
                sqlite3_reset(insert);
                if (step_rc != SQLITE_DONE) {
                    fputs("Import write failed\n", stderr);
                    goto done;
                }
                ++inserted;
            }
        }
        if (!dry_run) {
            if (sql(db, "COMMIT")) goto done;
            started = 0;
        }
    } else {
        inserted = count; /* dry-run against a missing or empty database */
        unchanged = 0;
    }
    if (dry_run) {
        printf("{\"dry_run\":true,\"validated\":%zu,\"would_insert\":%zu,\"inserted\":0,\"already_present\":%zu}\n",
               count, inserted, unchanged);
    } else {
        printf("{\"dry_run\":false,\"validated\":%zu,\"would_insert\":0,\"inserted\":%zu,\"already_present\":%zu}\n",
               count, inserted, unchanged);
    }
    rc = 0;

done:
    if (started && db) sql(db, "ROLLBACK");
    if (insert) sqlite3_finalize(insert);
    if (existing) sqlite3_finalize(existing);
    if (db && sqlite3_close(db) != SQLITE_OK) { fputs("Database close failed\n", stderr); rc = 1; }
    free(sorted);
    free(records);
    return rc;
}

/* ---- Canonical glorifier-memory-v2 revisions ----
 * Rows keep the exact canonical line, so an export returns the bytes that were
 * imported. The table is separate and user_version stays 1: older builds still
 * open, back up and restore the file. This program orders and compares
 * revisions but computes no digest. Check supersedesSha256 with
 * scripts/memory/memory_record_v2.py before an import. */
#define V2_MAX_LINES 10000
#define V2_MAX_BYTES (64L * 1024 * 1024)

typedef struct {
    ImportRecord base;
    char record_id[37];
    char classification[16];
    char source_revision[129]; /* empty means null; an empty string is refused */
    char source_sha256[65];
    char supersedes[65];
    char expires_at[25];
} RecordV2;

static int expect(JsonCursor *c, const char *literal) {
    size_t n = strlen(literal);
    if ((size_t)(c->end - c->p) < n || memcmp(c->p, literal, n) != 0) return 0;
    c->p += n;
    return 1;
}

/* One spelling per text: raw UTF-8, short escapes, \u00xx only for the other controls. */
static int canonical_string(JsonCursor *c, char *out, size_t outsz) {
    static const char shorts[] = "\"\\bfnrt", values[] = "\"\\\b\f\n\r\t";
    size_t len = 0;
    if (!expect(c, "\"")) return 0;
    while (c->p < c->end && *c->p != '"') {
        size_t width = 1;
        if (*c->p == '\\') {
            const char *found = c->p + 1 < c->end && c->p[1] ? strchr(shorts, c->p[1]) : NULL;
            char value;
            if (found) { value = values[found - shorts]; c->p += 2; }
            else {
                int low;
                if (!expect(c, "\\u00") || c->end - c->p < 2 || (c->p[0] != '0' && c->p[0] != '1') ||
                    (c->p[1] >= 'A' && c->p[1] <= 'F') || (low = hex_value(c->p[1])) < 0) return 0;
                value = (char)((c->p[0] - '0') * 16 + low);
                if (value == 0 || strchr(values, value)) return 0;
                c->p += 2;
            }
            if (len + 1 >= outsz) return 0;
            out[len++] = value;
            continue;
        }
        if (*c->p < 0x20) return 0;
        width = utf8_width(c->p);
        if (!width || (size_t)(c->end - c->p) < width || len + width >= outsz) return 0;
        memcpy(out + len, c->p, width);
        len += width;
        c->p += width;
    }
    out[len] = '\0';
    return expect(c, "\"");
}

static int nullable_string(JsonCursor *c, char *out, size_t outsz) {
    out[0] = '\0';
    if (expect(c, "null")) return 1;
    return canonical_string(c, out, outsz) && out[0] != '\0';
}

static int lower_hex(const char *s, size_t n) {
    size_t i;
    if (strlen(s) != n) return 0;
    for (i = 0; i < n; ++i) if (!is_digit((unsigned char)s[i]) && !(s[i] >= 'a' && s[i] <= 'f')) return 0;
    return 1;
}

static int canonical_version(JsonCursor *c, long long *out) {
    long long value = 0;
    int digits = 0;
    if (c->p >= c->end || *c->p == '0') return 0;
    while (c->p < c->end && is_digit(*c->p) && digits < 17) { value = value * 10 + (*c->p++ - '0'); ++digits; }
    *out = value;
    return digits > 0 && value <= 9007199254740991LL;
}

static int parse_v2(const char *line, size_t length, RecordV2 *r) {
    static const char *classifications[] = {"unclassified", "public", "internal", "confidential", "restricted"};
    static const char *categories[] = {"identity", "fact", "decision", "episode"};
    ImportRecord *b = &r->base;
    JsonCursor c;
    int i, known = 0;
    c.p = (const unsigned char *)line;
    c.end = c.p + length;
#define TEXT(name, field) (expect(&c, name) && canonical_string(&c, field, sizeof field))
#define MAYBE(name, field) (expect(&c, name) && nullable_string(&c, field, sizeof field))
    if (!TEXT("{\"category\":", b->category) || !TEXT(",\"classification\":", r->classification) ||
        !TEXT(",\"content\":", b->content) || !TEXT(",\"createdAt\":", b->created_at) ||
        !MAYBE(",\"expiresAt\":", r->expires_at) ||
        !TEXT(",\"format\":\"glorifier-memory-v2\",\"memoryKey\":", b->memory_key) ||
        !TEXT(",\"recordId\":", r->record_id) || !TEXT(",\"sourceRef\":", b->source_ref) ||
        !MAYBE(",\"sourceRevision\":", r->source_revision) || !MAYBE(",\"sourceSha256\":", r->source_sha256) ||
        !TEXT(",\"status\":\"NOT VERIFIED\",\"subjectId\":", b->subject) ||
        !MAYBE(",\"supersedesSha256\":", r->supersedes) || !TEXT(",\"tenantId\":", b->tenant) ||
        !TEXT(",\"updatedAt\":", b->updated_at) || !expect(&c, ",\"version\":") ||
        !canonical_version(&c, &b->version) || !expect(&c, "}") || c.p != c.end) return 0;
#undef TEXT
#undef MAYBE
    for (i = 0; i < 4; ++i) known += strcmp(b->category, categories[i]) == 0;
    for (i = 0; i < 5; ++i) known += strcmp(r->classification, classifications[i]) == 0;
    return known == 2 && valid_identifier(b->tenant) && valid_identifier(b->subject) &&
        valid_identifier(b->memory_key) && has_visible_text(b->content) && has_visible_text(b->source_ref) &&
        strncmp(r->record_id, "mem_", 4) == 0 && lower_hex(r->record_id + 4, 32) &&
        (!r->source_revision[0] || valid_identifier(r->source_revision)) &&
        (!r->source_sha256[0] || lower_hex(r->source_sha256, 64)) &&
        (!r->supersedes[0] || (lower_hex(r->supersedes, 64) && b->version > 1)) &&
        valid_timestamp(b->created_at) && valid_timestamp(b->updated_at) &&
        strcmp(b->updated_at, b->created_at) >= 0 &&
        (!r->expires_at[0] || (valid_timestamp(r->expires_at) && strcmp(r->expires_at, b->created_at) >= 0));
}

/* A bundle holds one scope in key and version order, each revision after the one it follows. */
static int follows_in_order(const RecordV2 *previous, const RecordV2 *r) {
    int order = strcmp(previous->base.memory_key, r->base.memory_key);
    if (order != 0) return order < 0;
    return r->base.version == previous->base.version + 1 && r->supersedes[0] &&
        strcmp(r->record_id, previous->record_id) == 0 &&
        strcmp(r->base.created_at, previous->base.created_at) == 0 &&
        strcmp(r->base.updated_at, previous->base.updated_at) >= 0;
}

/* Returns the byte length without the line feed, 0 at the end, or -1 for an unusable line. */
static long read_v2_line(FILE *stream, char *line) {
    long n = 0;
    int c;
    while ((c = fgetc(stream)) != EOF) {
        if (c == '\n') { line[n] = '\0'; return n ? n : -1; }
        if (c == 0 || n + 1 >= IMPORT_MAX_LINE) return -1;
        line[n++] = (char)c;
    }
    return n || ferror(stream) ? -1 : 0;
}

static int table_exists(sqlite3 *db, const char *name) {
    sqlite3_stmt *stmt = NULL;
    int found = 0;
    if (prepare(db, &stmt, "SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?1")) return -1;
    bind_text(stmt, 1, name);
    found = sqlite3_step(stmt) == SQLITE_ROW;
    sqlite3_finalize(stmt);
    return found;
}

/* Open without creating or changing anything; *db stays NULL when there is no v2 table yet. */
static int open_v2_read_only(const char *path, sqlite3 **db) {
    struct stat info;
    int empty = 0, found;
    if (stat(path, &info) != 0) {
        if (errno == ENOENT) return 0;
        fputs("Cannot access memory database\n", stderr);
        return 1;
    }
    if (sqlite3_open_v2(path, db, SQLITE_OPEN_READONLY, NULL) != SQLITE_OK) {
        fputs("Cannot open memory database read-only\n", stderr);
        return 1;
    }
    sqlite3_busy_timeout(*db, 5000);
    found = dry_run_schema_check(*db, &empty) ? -1 : table_exists(*db, "memory_v2");
    if (found != 1) { sqlite3_close(*db); *db = NULL; }
    return found < 0;
}

/* Read the next bundle line into r: 1 if it is valid here, 0 at the end, -1 if not. */
static int next_v2(FILE *stream, char *line, const RecordV2 *previous, RecordV2 *r,
                   const char *tenant, const char *subject, long *length) {
    *length = read_v2_line(stream, line);
    if (*length == 0) return 0;
    memset(r, 0, sizeof *r);
    return *length > 0 && parse_v2(line, (size_t)*length, r) && strcmp(r->base.tenant, tenant) == 0 &&
           strcmp(r->base.subject, subject) == 0 && (!previous || follows_in_order(previous, r)) ? 1 : -1;
}

static const char *v2_schema =
    "CREATE TABLE IF NOT EXISTS memory_v2 (tenant_id TEXT NOT NULL, subject_id TEXT NOT NULL,"
    "memory_key TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0), record_id TEXT NOT NULL,"
    "line TEXT NOT NULL, PRIMARY KEY(tenant_id,subject_id,memory_key,version)) WITHOUT ROWID;"
    "CREATE INDEX IF NOT EXISTS memory_v2_record_id ON memory_v2(tenant_id,subject_id,record_id)";

/* Add new records and next revisions of one scope, all or nothing. Identical rows are
 * skipped. A revision is added to a stored record only when the same file also carries
 * the stored newest revision byte for byte, so a fork can never be mistaken for progress. */
static int import_v2(const char *database, const char *tenant, const char *subject, const char *file, int dry_run) {
    sqlite3 *db = NULL;
    sqlite3_stmt *lookup = NULL, *newest = NULL, *owner = NULL, *seen = NULL, *insert = NULL;
    FILE *stream = NULL;
    RecordV2 *records = calloc(2, sizeof *records), *previous = NULL;
    char *line = malloc(IMPORT_MAX_LINE + 1);
    char **snapshot = calloc(V2_MAX_LINES, sizeof *snapshot);
    long n, bytes = 0;
    long long held = 0;
    int state, expected = 0, count = 0, added = 0, present = 0, started = 0, rc = 1;
    const char *problem = NULL;
    if (!records || !line || !snapshot) { fputs("Import allocation failed\n", stderr); goto done; }
    if (!valid_identifier(tenant) || !valid_identifier(subject)) {
        fputs("Invalid import tenant or subject\n", stderr); rc = 2; goto done;
    }
    /* Read the whole file once before a missing database can be created. */
    if (!(stream = fopen(file, "rb"))) { fputs("Cannot open import file\n", stderr); goto done; }
    while ((state = next_v2(stream, line, previous, &records[count % 2], tenant, subject, &n)) != 0) {
        previous = &records[count % 2];
        bytes += n + 1;
        if (++count > V2_MAX_LINES || state < 0 || bytes > V2_MAX_BYTES) {
            if (ferror(stream)) { fputs("Import read failed\n", stderr); goto done; }
            fprintf(stderr, "Import rejected: invalid memory-v2 bundle at line %d\n", count);
            rc = 2; goto done;
        }
        /* A NUL replaces each mandatory LF, keeping the copy within V2_MAX_BYTES. */
        snapshot[expected] = strdup(line);
        if (!snapshot[expected]) { fputs("Import allocation failed\n", stderr); goto done; }
        ++expected;
    }
    if (count == 0) {
        printf("{\"dry_run\":%s,\"validated\":0,\"added\":0,\"already_present\":0}\n", dry_run ? "true" : "false");
        rc = 0; goto done;
    }
    if (fseek(stream, 0, SEEK_SET) != 0) { fputs("Cannot rewind import file\n", stderr); goto done; }
    previous = NULL;
    count = 0;

    if (dry_run) {
        if (open_v2_read_only(database, &db)) goto done;
        if (!db && (sqlite3_open(":memory:", &db) != SQLITE_OK || sql(db, v2_schema))) goto done;
    } else {
        if (database_open(database, &db) || sql(db, "BEGIN IMMEDIATE")) goto done;
        started = 1;
        if (sql(db, v2_schema)) goto done;
    }
    if (sql(db, "CREATE TEMP TABLE file_ids(record_id TEXT PRIMARY KEY) WITHOUT ROWID") ||
        prepare(db, &lookup, "SELECT line FROM main.memory_v2 WHERE tenant_id=?1 AND subject_id=?2 AND memory_key=?3 AND version=?4") ||
        prepare(db, &newest, "SELECT max(version) FROM main.memory_v2 WHERE tenant_id=?1 AND subject_id=?2 AND memory_key=?3") ||
        prepare(db, &owner, "SELECT 1 FROM main.memory_v2 WHERE tenant_id=?1 AND subject_id=?2 AND record_id=?4 AND memory_key<>?3") ||
        prepare(db, &seen, "INSERT INTO temp.file_ids VALUES(?1)") ||
        (!dry_run && prepare(db, &insert, "INSERT INTO main.memory_v2(tenant_id,subject_id,memory_key,version,record_id,line) "
                                          "VALUES(?1,?2,?3,?4,?5,?6)"))) goto done;
    /* The file can change while this waits for the database, so check every line again. */
    while ((state = next_v2(stream, line, previous, &records[count % 2], tenant, subject, &n)) > 0 && count < expected) {
        RecordV2 *r = &records[count % 2];
        const char *key = r->base.memory_key;
        int same_key, step;
        ++count;
        if (strcmp(snapshot[count - 1], line) != 0) { problem = "the file changed while it was read"; break; }
        same_key = previous && strcmp(previous->base.memory_key, key) == 0;
        if (!same_key) {
            sqlite3_reset(newest); sqlite3_reset(owner); sqlite3_reset(seen);
            bind_text(newest, 1, tenant); bind_text(newest, 2, subject); bind_text(newest, 3, key);
            if (sqlite3_step(newest) != SQLITE_ROW) goto done;
            held = sqlite3_column_int64(newest, 0);
            bind_text(seen, 1, r->record_id);
            bind_text(owner, 1, tenant); bind_text(owner, 2, subject); bind_text(owner, 3, key); bind_text(owner, 4, r->record_id);
            step = sqlite3_step(owner);
            if (step == SQLITE_ROW || sqlite3_step(seen) != SQLITE_DONE) { problem = "one recordId is used for two keys"; break; }
            if (step != SQLITE_DONE) goto done;
        }
        sqlite3_reset(lookup);
        bind_text(lookup, 1, tenant); bind_text(lookup, 2, subject); bind_text(lookup, 3, key);
        sqlite3_bind_int64(lookup, 4, r->base.version);
        step = sqlite3_step(lookup);
        if (step == SQLITE_ROW) {
            const unsigned char *stored = sqlite3_column_text(lookup, 0);
            if (!stored || strcmp((const char *)stored, line) != 0) { problem = "a stored revision is different"; break; }
            ++present;
        } else if (step != SQLITE_DONE) {
            fputs("Import lookup failed\n", stderr); goto done;
        } else if (!held && !same_key && r->supersedes[0]) {
            problem = "the named predecessor is missing"; break;
        } else if (held && (!same_key || r->base.version != held + 1)) {
            problem = "the stored newest revision is not in this file"; break;
        } else {
            if (!dry_run) {
                sqlite3_reset(insert);
                bind_text(insert, 1, tenant); bind_text(insert, 2, subject); bind_text(insert, 3, key);
                sqlite3_bind_int64(insert, 4, r->base.version);
                bind_text(insert, 5, r->record_id); bind_text(insert, 6, line);
                if (sqlite3_step(insert) != SQLITE_DONE) { fputs("Import write failed\n", stderr); goto done; }
            }
            if (held) held = r->base.version;
            ++added;
        }
        previous = r;
    }
    if (!problem && (state != 0 || count != expected)) problem = "the file changed while it was read";
    if (problem) {
        fprintf(stderr, "Import rejected: conflict at line %d: %s\n", count, problem);
        rc = 2; goto done;
    }
    if (started) { if (sql(db, "COMMIT")) goto done; started = 0; }
    printf("{\"dry_run\":%s,\"validated\":%d,\"added\":%d,\"already_present\":%d}\n",
           dry_run ? "true" : "false", count, added, present);
    rc = 0;
done:
    sqlite3_finalize(lookup); sqlite3_finalize(newest); sqlite3_finalize(owner);
    sqlite3_finalize(seen); sqlite3_finalize(insert);
    if (started) sql(db, "ROLLBACK");
    if (db && sqlite3_close(db) != SQLITE_OK) { fputs("Database close failed\n", stderr); rc = 1; }
    if (stream) fclose(stream);
    while (expected > 0) free(snapshot[--expected]);
    free(snapshot);
    free(line); free(records);
    return rc;
}

/* Print every stored revision of one scope as a bundle, or nothing if any row is damaged. */
static int export_v2(const char *database, const char *tenant, const char *subject) {
    sqlite3 *db = NULL;
    sqlite3_stmt *stmt = NULL;
    RecordV2 *records = calloc(2, sizeof *records);
    int pass, step = SQLITE_DONE, rc = 1;
    if (!records) { fputs("Export allocation failed\n", stderr); return 1; }
    if (!valid_identifier(tenant) || !valid_identifier(subject)) {
        fputs("Invalid export tenant or subject\n", stderr); free(records); return 2;
    }
    if (open_v2_read_only(database, &db)) goto done;
    if (!db) { fputs("No memory-v2 records in this database\n", stderr); rc = 3; goto done; }
    if (sql(db, "BEGIN") || prepare(db, &stmt, "SELECT memory_key,version,record_id,line FROM main.memory_v2 "
            "WHERE tenant_id=?1 AND subject_id=?2 ORDER BY memory_key,version LIMIT 10001")) goto done;
    bind_text(stmt, 1, tenant); bind_text(stmt, 2, subject);
    for (pass = 0; pass < 2; ++pass) {
        RecordV2 *previous = NULL;
        long bytes = 0;
        int count = 0;
        while ((step = sqlite3_step(stmt)) == SQLITE_ROW) {
            const char *line = (const char *)sqlite3_column_text(stmt, 3);
            int length = sqlite3_column_bytes(stmt, 3);
            if (pass) { fputs(line, stdout); putchar('\n'); continue; }
            RecordV2 *r = &records[count % 2];
            memset(r, 0, sizeof *r);
            bytes += length + 1;
            if (++count > V2_MAX_LINES || bytes > V2_MAX_BYTES || !line || strlen(line) != (size_t)length ||
                length + 1 > IMPORT_MAX_LINE || !parse_v2(line, (size_t)length, r) ||
                strcmp(r->base.tenant, tenant) != 0 || strcmp(r->base.subject, subject) != 0 ||
                strcmp(r->base.memory_key, (const char *)sqlite3_column_text(stmt, 0)) != 0 ||
                r->base.version != sqlite3_column_int64(stmt, 1) ||
                strcmp(r->record_id, (const char *)sqlite3_column_text(stmt, 2)) != 0 ||
                (previous && !follows_in_order(previous, r))) {
                fprintf(stderr, "Export refused: stored revision %d is damaged or over budget\n", count);
                goto done;
            }
            previous = r;
        }
        if (step != SQLITE_DONE) { fputs("Export read failed\n", stderr); goto done; }
        sqlite3_reset(stmt);
    }
    if (fflush(stdout) != 0 || ferror(stdout)) { fputs("Export write failed\n", stderr); goto done; }
    rc = 0;
done:
    sqlite3_finalize(stmt);
    if (db) { sqlite3_exec(db, "ROLLBACK", NULL, NULL, NULL); sqlite3_close(db); }
    free(records);
    return rc;
}

/* Remove one record with its whole history. Backups and other copies keep theirs. */
static int erase_v2(sqlite3 *db, const char *tenant, const char *subject, const char *key) {
    sqlite3_stmt *stmt = NULL;
    int rc;
    if (!valid_identifier(tenant) || !valid_identifier(subject) || !valid_identifier(key)) return 2;
    if (sql(db, v2_schema) ||
        prepare(db, &stmt, "DELETE FROM main.memory_v2 WHERE tenant_id=?1 AND subject_id=?2 AND memory_key=?3")) return 1;
    bind_text(stmt, 1, tenant); bind_text(stmt, 2, subject); bind_text(stmt, 3, key);
    rc = sqlite3_step(stmt);
    sqlite3_finalize(stmt);
    if (rc != SQLITE_DONE) { fprintf(stderr, "Erase failed: %s\n", sqlite3_errmsg(db)); return 1; }
    printf("{\"erased_revisions\":%d}\n", sqlite3_changes(db));
    return 0;
}

static void usage(void) {
    fputs("Usage: glorifier-memory DB put SCOPE KEY VALUE SOURCE\n"
          "       glorifier-memory DB seed\n"
          "       glorifier-memory DB get SCOPE KEY\n"
          "       glorifier-memory DB list SCOPE\n"
          "       glorifier-memory DB delete SCOPE KEY\n"
          "       glorifier-memory DB integrity\n"
          "       glorifier-memory DB backup DESTINATION\n"
          "       glorifier-memory DB import SCOPE TENANT SUBJECT CATEGORY JSONL [--dry-run]\n"
          "       glorifier-memory DB import-v2 TENANT SUBJECT BUNDLE [--dry-run]\n"
          "       glorifier-memory DB export-v2 TENANT SUBJECT\n"
          "       glorifier-memory DB erase-v2 TENANT SUBJECT KEY\n", stderr);
}

int main(int argc, char **argv) {
    sqlite3 *db = NULL;
    int rc = 2;
    if (argc < 3 || !valid(argv[1], 4096)) { usage(); return 2; }
    if (strcmp(argv[2], "import") == 0) {
        int dry_run = 0;
        if (argc == 9 && strcmp(argv[8], "--dry-run") == 0) dry_run = 1;
        else if (argc != 8) { usage(); return 2; }
        return import_command(argv[1], argv[3], argv[4], argv[5], argv[6], argv[7], dry_run);
    }
    if (strcmp(argv[2], "import-v2") == 0) {
        if (argc != 6 && (argc != 7 || strcmp(argv[6], "--dry-run") != 0)) { usage(); return 2; }
        return import_v2(argv[1], argv[3], argv[4], argv[5], argc == 7);
    }
    if (strcmp(argv[2], "export-v2") == 0) {
        if (argc != 5) { usage(); return 2; }
        return export_v2(argv[1], argv[3], argv[4]);
    }
    if (database_open(argv[1], &db)) { if (db) sqlite3_close(db); return 1; }
    if (strcmp(argv[2], "seed") == 0 && argc == 3) rc = seed(db);
    else if (strcmp(argv[2], "put") == 0 && argc == 7) rc = put(db, argv[3], argv[4], argv[5], argv[6]);
    else if (strcmp(argv[2], "get") == 0 && argc == 5) rc = get(db, argv[3], argv[4]);
    else if (strcmp(argv[2], "list") == 0 && argc == 4) rc = list(db, argv[3]);
    else if (strcmp(argv[2], "delete") == 0 && argc == 5) rc = remove_key(db, argv[3], argv[4]);
    else if (strcmp(argv[2], "integrity") == 0 && argc == 3) rc = integrity(db);
    else if (strcmp(argv[2], "backup") == 0 && argc == 4) rc = backup(db, argv[3]);
    else if (strcmp(argv[2], "erase-v2") == 0 && argc == 6) rc = erase_v2(db, argv[3], argv[4], argv[5]);
    else usage();
    if (sqlite3_close(db) != SQLITE_OK) { fputs("Database close failed\n", stderr); return 1; }
    return rc;
}