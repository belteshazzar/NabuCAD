/*
 * NabuCAD core — the modelling runtime as one C library.
 *
 * A project (a set of named files with a main.js entry) runs on the lamassu
 * JavaScript engine; the geometry is Manifold through its C binding. The same
 * library is linked into the browser (Emscripten), a native command line tool,
 * and a Swift package: nothing here depends on the host platform.
 *
 * Threading: one NabuCore is single-threaded. Use it from one thread.
 */
#ifndef NABUCAD_H
#define NABUCAD_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct NabuCore NabuCore;

/* One project file. `data` is bytes; scripts and fonts names decide how it is read. */
typedef struct NabuFile {
    const char *name;   /* project-relative path, e.g. "main.js", "parts/lid.js", "Logo.ttf" */
    const void *data;
    size_t len;
} NabuFile;

typedef enum NabuMessageKind {
    NABU_LOG = 0,   /* log(), print(), echo() output */
    NABU_WARN = 1   /* warnings: empty parts, printability, ... */
} NabuMessageKind;

/* Receives messages during a run. `file` may be NULL and `line` 0 when unknown. */
typedef void (*NabuMessageFn)(void *ud, NabuMessageKind kind, const char *text,
                               const char *file, int line);

/* One built part. Buffers belong to the core and stay valid until the next run or nabu_free. */
typedef struct NabuPart {
    const char *name;        /* "lid", or "Part 3" when the script gave no name */
    int named;               /* 1 if the script named it */
    const char *color;       /* "#rrggbb" */
    int ghost;
    int hidden;
    const float *positions;  /* n_verts * 3 floats, Y up, millimetres */
    size_t n_verts;
    const uint32_t *indices; /* n_tris * 3 vertex indices */
    size_t n_tris;
    double volume;           /* mm^3 */
} NabuPart;

/* The printer profile the script declared with printer(); `declared` is 0 when it did not. */
typedef struct NabuProfile {
    int declared;
    double nozzle;
    double layer;
    double hole_compensation;
    const char *material; /* NULL when none */
} NabuProfile;

NabuCore *nabu_new(void);
void       nabu_free(NabuCore *core);

void nabu_set_message_fn(NabuCore *core, NabuMessageFn fn, void *ud);

/*
 * Runs the project: evaluates main.js and collects the shapes it returns or
 * show()s. Returns 0 on success, 1 on a script error (see nabu_error_*),
 * 2 when the runtime itself failed (out of memory, engine fault).
 * A script error is what the script threw, or a promise rejected with nothing
 * handling it once every job has run (an async function called without await):
 * that fails the build as it ends a Node process, the script's own error first,
 * then the oldest such rejection. A script still waiting on a promise that
 * nothing settles is an error too.
 * Parts from the previous run are released when a new run starts.
 */
int nabu_run(NabuCore *core, const NabuFile *files, size_t n_files);

/*
 * The memory a run may use: the engine's heap and the geometry kernel's meshes together, in bytes;
 * 0 = no limit (the default natively; 1.5 GB in the WebAssembly build). Past it the run ends with
 * the build error "The model needs more memory than a build may use (N MB)" at the line the script
 * had reached. Running out of system memory first ends the run the same way, where the system says
 * so (WebAssembly, and a native allocator that returns NULL): it is no longer a crash. A native host
 * that is killed rather than refused (iOS) should set a limit below what it may use.
 * The kernel's meshes are counted for the whole process, so cores that build at once share the limit.
 */
void   nabu_set_memory_limit(NabuCore *core, size_t bytes);
size_t nabu_memory_limit(const NabuCore *core);

/*
 * Stops the run in progress: the script at its next instruction, a boolean evaluation between its
 * sub-booleans. nabu_run then returns 1 with the error "The build was stopped" at the line the
 * script had reached. May be called from any thread (not from a signal handler); a call when no run
 * is in progress is forgotten when the next run starts. A host keeps its own time limit with this.
 */
void nabu_interrupt(NabuCore *core);

/* Bytes the geometry kernel's meshes hold now, every core of the process together (a diagnostic). */
size_t nabu_geometry_held(void);

/*
 * Checks one script's syntax as a run would compile it, without running it or loading what it imports:
 * for an editor, on every pause in typing. `name` decides the rules: main.js may return at top level.
 * Returns 0 when it compiles; 1 on a syntax error, with the message (static) in *message, its 1-based
 * line in *line and 1-based column in UTF-16 code units in *column (0 when the error is past the end of
 * the text and *line is the last line); 2 when out of memory. Uses the core's engine context but leaves
 * the last run's results alone.
 */
int nabu_check_script(NabuCore *core, const char *name, const char *source, size_t len,
                       const char **message, int *line, int *column);

/* After a failed run: the message, and where it came from (file NULL / line 0 when unknown). */
const char *nabu_error(const NabuCore *core);
const char *nabu_error_file(const NabuCore *core);
int         nabu_error_line(const NabuCore *core);

size_t           nabu_part_count(const NabuCore *core);
const NabuPart *nabu_part(const NabuCore *core, size_t index);

/* Annotations from dimension() and mark(), as JSON records in script order:
 * {"type":"dimension","a":[x,y,z],"b":[x,y,z],"label":"12 mm","length":12} or {"type":"mark","p":[x,y,z],"text":"tip"} */
size_t      nabu_annotation_count(const NabuCore *core);
const char *nabu_annotation(const NabuCore *core, size_t index);

/* The profile of the last run (declared == 0 when the script declared none). */
const NabuProfile *nabu_profile(const NabuCore *core);

/*
 * Outlines of a string in a bundled or project font, for a host that draws labels (the render sheet):
 * JSON {"rings":[[[x,y],...],...],"width":w} in millimetres, baseline at y = 0, or NULL with the reason
 * in nabu_error(). align: 0 left, 1 centre, 2 right. The string is owned by the core until the next call.
 */
const char *nabu_text_outlines(NabuCore *core, const char *text, const char *font, double size, int align,
                                double letter_spacing, int kerning, int curve_segments);

/*
 * The part of a mesh on one side of an axis-aligned plane (axis 0 = x, 1 = y, 2 = z, keeping coordinates
 * <= value), as a closed mesh with the cut face filled, for section renders. Returns 0 and fills *out,
 * 1 when nothing remains (out is zeroed), 2 on failure (nabu_error). Buffers belong to the core until
 * the next call. The mesh must be closed, as a part's mesh is.
 */
int nabu_cut_mesh(NabuCore *core, const float *positions, size_t n_verts, const uint32_t *indices, size_t n_tris,
                   int axis, double value, NabuPart *out);

/* Milliseconds the last run took. */
double nabu_last_run_ms(const NabuCore *core);

/* ---- .temen archives (a plain zip), independent of any NabuCore --------------------------- */
typedef struct NabuArchive NabuArchive;

/* Reads a zip held in memory (CRCs checked; at most 65535 entries and 1 GiB uncompressed).
 * NULL on failure, with a static message in *error when error is not NULL. */
NabuArchive    *nabu_archive_read(const void *bytes, size_t len, const char **error);
size_t           nabu_archive_count(const NabuArchive *archive);
/* Reads a .temen project with the web app's rules (Project.fromZip in src/project.js): paths normalized
 * ('\\' to '/', '.' and '..' resolved), folders, __MACOSX/, dotfiles and paths outside the project
 * dropped, and main.js guaranteed (a lone script becomes main.js, otherwise no main.js is an error).
 * Entries under .assistant/ (the app's own data, e.g. the conversation) are kept apart as extras. */
NabuArchive    *nabu_project_read(const void *bytes, size_t len, const char **error);
size_t           nabu_archive_extra_count(const NabuArchive *archive);
const NabuFile *nabu_archive_extra(const NabuArchive *archive, size_t index);
/* Entry `index` (folders are never entries): its name and bytes, owned by the archive until
 * nabu_archive_free. For nabu_archive_read the names are exactly as stored. */
const NabuFile *nabu_archive_entry(const NabuArchive *archive, size_t index);
void             nabu_archive_free(NabuArchive *archive);

/* Writes files as a zip, deflated at `level` 0..9 (6 when out of range). Returns a buffer of *out_len
 * bytes to release with nabu_buffer_free, or NULL with a static message in *error. */
void *nabu_archive_write(const NabuFile *files, size_t n_files, int level, size_t *out_len, const char **error);
void  nabu_buffer_free(void *buffer);

/* ---- the assistant conversation in a .temen (format 2: core/CONVERSATION.md) ---------------------
 * Independent of any NabuCore. Packing takes the conversation as an app holds it (JSON, with base64
 * sources inline and {"$blob": key} references to bytes passed in `blobs` under the app's own keys) and
 * returns archive entries: .assistant/conversation.json and .assistant/blobs/<sha256>, every blob
 * referenced, references rewritten to the SHA-256. Unpacking takes a project's entries (or just its
 * extras from nabu_project_read), checks format 2 and every blob's hash, restores base64 sources inline
 * and returns the JSON with the remaining references (by SHA-256) and their bytes; NULL with *error NULL
 * means the files hold no conversation. Errors are malloc'd messages to free with nabu_buffer_free. */
typedef struct NabuBlob {
    const char *key;
    const void *data;
    size_t len;
} NabuBlob;
NabuFile *nabu_conversation_pack(const char *json, size_t len, const NabuBlob *blobs, size_t n_blobs,
                                   size_t *n_files, char **error);
void       nabu_files_free(NabuFile *files, size_t n_files); /* names and data malloc'd */

typedef struct NabuConversation NabuConversation;
NabuConversation *nabu_conversation_unpack(const NabuFile *files, size_t n_files, char **error);
const char        *nabu_conversation_json(const NabuConversation *conversation, size_t *len); /* 0-terminated */
size_t             nabu_conversation_blob_count(const NabuConversation *conversation);
const NabuBlob   *nabu_conversation_blob(const NabuConversation *conversation, size_t index);
void               nabu_conversation_free(NabuConversation *conversation);

/* ---- STL and 3MF, independent of any NabuCore (the web app's src/export.js, byte for byte) ----
 * Every part given is written, so leave out ghosts and hidden parts as the apps do. Coordinates go out
 * Z up, as slicers expect: (x, y, z) -> (x, -z, y), so the build plate y = 0 becomes z = 0. Returns a
 * buffer of *out_len bytes to release with nabu_buffer_free, or NULL with a static message in *error. */
void *nabu_write_stl(const NabuPart *parts, size_t n_parts, size_t *out_len, const char **error); /* binary, one solid */
void *nabu_write_3mf(const NabuPart *parts, size_t n_parts, size_t *out_len, const char **error); /* named, coloured objects */

/* ---- the render sheet (the web app's src/render.js, pixel for pixel) ----------------------------- */
typedef struct NabuRenderOptions {
    const char *views;          /* comma-separated, in order: iso, top, bottom, front, back, left, right (NULL: iso) */
    int width, height;          /* one view in pixels (0: 480 x 360) */
    int supersample;            /* 0: 2 */
    int labels;                 /* view titles with the size, part names, scale bar, axis triad */
    int no_ghosts;              /* leave ghost parts out (they are drawn translucent otherwise) */
    int has_section;            /* cut every part open at section_axis = section_value (0 x, 1 y, 2 z), */
    int section_axis;           /* keeping coordinates <= value, and paint the cut faces */
    double section_value;
    const char *const *annotations; size_t n_annotations; /* nabu_annotation records: dimensions and marks */
} NabuRenderOptions;
/* A sheet of the views as PNG (*out_len bytes, release with nabu_buffer_free), or NULL with a static
 * message in *error. Hidden parts are left out. The core draws the labels, so it needs the NabuCore
 * (its bundled fonts); the parts may come from any build. */
void *nabu_render_views(NabuCore *core, const NabuPart *parts, size_t n_parts, const NabuRenderOptions *options,
                         size_t *out_len, const char **error);

/* ---- pointing and measuring (the web app's src/pick-geometry.js, word for word) -------------------
 * A pick holds one part's mesh topology (vertices welded, faces found as needed); build it once per mesh.
 * The positions and indices are copied out; Y up, millimetres, as nabu_part gives them. */
typedef struct NabuPick NabuPick;
NabuPick *nabu_pick_new(const float *positions, size_t n_verts, const uint32_t *indices, size_t n_tris);
void       nabu_pick_free(NabuPick *pick);
/* The surface triangle `tri` belongs to, as JSON: kind "flat" (normal, offset) or "curved" (shape
 * "cylinder" | "sphere" | "surface", radius, convex, center, axis, length, span in degrees), area, bounds
 * {min, max}, centroid, tris (every triangle of the surface, for highlighting), label (short, for a chip:
 * "lid · Ø6 hole along Y") and description (for the assistant). `part` names the part; `point` is where
 * the user tapped. NULL when tri is out of range. The string belongs to the pick until its next call. */
const char *nabu_pick_surface(NabuPick *pick, size_t tri, const char *part, const double point[3]);
/* Between two tapped points (each on a triangle of a pick; snapped: it landed on a corner), as JSON:
 * distance, delta (|dx|, |dy|, |dz|), gap (the distance between two parallel flat faces, else null), label
 * ("Measured 12.5 mm") and text (for the assistant). The string belongs to pick_a until its next call. */
const char *nabu_pick_measure(NabuPick *pick_a, size_t tri_a, const char *part_a, const double point_a[3], int snapped_a,
                               NabuPick *pick_b, size_t tri_b, const char *part_b, const double point_b[3], int snapped_b);

/* Version strings of the pieces, for a report or an about box. */
const char *nabu_version(void);

#ifdef __cplusplus
}
#endif

#endif /* NABUCAD_H */
