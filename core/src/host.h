/* Internal state shared by host.c (engine, modules, run loop) and natives.c (the __cad namespace). */
#ifndef NABU_HOST_H
#define NABU_HOST_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "lamassu.h"
#include "nabucad.h"

typedef struct ManifoldManifold ManifoldManifold;
typedef struct ManifoldCrossSection ManifoldCrossSection;

/* A file handed to nabu_run, kept for the duration of the run. */
typedef struct NabuHostFile {
    char *name;
    const uint8_t *data;
    size_t len;
    uint16_t *src16;   /* the module source as the engine saw it (set when loaded); for error lines */
    size_t len16;
    int user_lines;    /* lines in the file as the user wrote it; a position in the wrapper's tail maps to the last one */
} NabuHostFile;

/* A font the runtime can draw text with: bundled (embedded at build) or a project file (for one run). */
typedef struct NabuFont {
    char *name;
    char key[256];        /* normalised name: lower case, no spaces/hyphens/underscores */
    const uint8_t *data;
    size_t len;
    bool project;
    bool parsed;
    void *info;           /* stbtt_fontinfo, lazily parsed */
} NabuFont;

typedef struct NabuMessage {
    NabuMessageKind kind;
    char *text;
    char *file;
    int line;
} NabuMessage;

struct NabuCore {
    JsVm *vm;
    JsContext *ctx;
    bool prelude_loaded;

    /* GC-protected slots the run loop keeps values in. */
    JsValue cad_ns;        /* the __cad object */
    JsValue api_begin;     /* prelude's begin(): resets the run's state before main.js evaluates */
    JsValue api_run;       /* prelude's run(result): main.js's returned value -> parts */
    JsValue slot_a, slot_b, slot_c;
    struct NabuUnhandled *unhandled; /* promises rejected with nothing reacting to them, oldest first */

    /* the project of the current run */
    NabuHostFile *files;
    size_t n_files;
    uint16_t canon_buf[1024];

    /* results */
    NabuPart *parts;
    size_t n_parts, cap_parts;
    char *scratch_text;      /* nabu_text_outlines result */
    float *cut_positions;    /* nabu_cut_mesh result */
    uint32_t *cut_indices;
    NabuFont *fonts;
    size_t n_fonts, cap_fonts;
    NabuProfile profile;
    char **annotations;      /* JSON records from dimension() and mark(), in order */
    size_t n_annotations, cap_annotations;
    char *error, *error_file;
    int error_line;
    double last_ms;

    NabuMessageFn message_fn;
    void *message_ud;

    /* guard.cpp: the build's memory limit (engine and geometry together; 0 = none), whether the run met
     * it, a geometry kernel failure's message, and the stopping state (NabuGuard) */
    size_t memory_limit;
    bool memory_exceeded;
    char kernel_error[200];
    void *guard;
};

/* A native of the __cad namespace; registered through nabu_guarded_native with the entry as userdata. */
typedef struct NabuNativeEntry { const char *name; JsNativeFn fn; } NabuNativeEntry;

/* guard.cpp */
bool nabu_guard_init(NabuCore *core);
void nabu_guard_free(NabuCore *core);
bool nabu_guard_begin(NabuCore *core);      /* a run starts on this thread */
void nabu_guard_end(NabuCore *core);
bool nabu_guard_stopped(NabuCore *core);    /* nabu_interrupt was called during this run */
void nabu_guard_sync_limit(NabuCore *core); /* the engine's share of the limit: what the geometry leaves */
struct ManifoldExecutionContext *nabu_guard_context(NabuCore *core);
void nabu_attach_context(ManifoldManifold *m, struct ManifoldExecutionContext *ctx);
bool nabu_guarded_native(JsContext *ctx, JsValue this_val, const JsValue *args, int argc, JsValue *result);
bool nabu_guard_call(NabuCore *core, bool (*fn)(NabuCore *, void *), void *arg);
int nabu_cut_mesh_unguarded(NabuCore *core, const float *positions, size_t n_verts, const uint32_t *indices, size_t n_tris,
                             int axis, double value, NabuPart *out);
void nabu_note_error(NabuCore *core, const char *msg); /* host.c: nabu_error() until the next run */

/* host.c */
void nabu_message(NabuCore *core, NabuMessageKind kind, const char *text, const char *file, int line);
uint16_t *nabu_utf8_to_utf16(const char *s, size_t len, size_t *out_len);
char *nabu_utf16_to_utf8(const uint16_t *u, size_t len);
char *nabu_value_to_utf8(NabuCore *core, JsValue v);           /* ToString; malloc'd */
JsValue nabu_atom(NabuCore *core, const char *ascii);
JsValue nabu_string(NabuCore *core, const char *utf8, size_t len);
/* obj[name] = value with key and value rooted across the set (a safe point); false on OOM */
bool nabu_object_set(NabuCore *core, JsValue obj, const char *name, JsValue value);
JsValue nabu_type_error(NabuCore *core, const char *msg);      /* a TypeError value to throw */
JsValue nabu_range_error(NabuCore *core, const char *msg);
JsValue nabu_plain_error(NabuCore *core, const char *msg);           /* a plain Error */
#define error_plain nabu_plain_error
/* The innermost frame that lies in a project file: its name (owned by the core) and 1-based line. */
bool nabu_locate(NabuCore *core, const JsStackFrame *frames, size_t n, const char **file, int *line);
/* Where the running script is right now (for a native: its caller's line in the user's file). */
bool nabu_where(NabuCore *core, const char **file, int *line);

/* host.c: a project file by its path, or NULL */
const NabuHostFile *nabu_find_file(NabuCore *core, const char *name);

/* image.c */
bool nabu_install_assets(NabuCore *core, JsValue ns);

/* text.c */
bool nabu_fonts_init(NabuCore *core);
void nabu_fonts_set_project(NabuCore *core, const NabuHostFile *files, size_t n_files);
void nabu_fonts_free(NabuCore *core);
bool nabu_install_text(NabuCore *core, JsValue ns);

/* natives.c */
bool nabu_install_cad(NabuCore *core);                        /* creates __cad on the globals */
/* Shapes and sketches are host objects owning their Manifold object (freed by the collector);
 * _new adopts the object (deleting it and returning undefined on OOM), _get is NULL for anything else. */
JsValue nabu_handle_new(NabuCore *core, ManifoldManifold *m);
ManifoldManifold *nabu_handle_get(NabuCore *core, JsValue h);
/* Before evaluating shapes outside a native (collecting parts): collect garbage once if any of them is
 * an unevaluated boolean tree, then evaluate those, so the result does not depend on when the
 * collector last ran (see natives.c). The handles must be rooted. */
void nabu_settle(NabuCore *core, const JsValue *handles, size_t n);
JsValue nabu_cs_new(NabuCore *core, ManifoldCrossSection *cs);
ManifoldCrossSection *nabu_cs_get(NabuCore *core, JsValue h);

#endif
