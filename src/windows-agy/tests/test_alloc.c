// test_alloc.c - mem_alloc / mem_free của bộ test: mỗi khối có vùng canh ở hai đầu và được đếm.
// Ghi tràn (trước hoặc sau khối), giải phóng hai lần, và quên giải phóng đều bị bắt ở cuối bộ test.
#include "test.h"

#define GUARD 32
#define GUARD_BYTE 0xFD
#define MAGIC_LIVE 0xA110CA7Eu
#define MAGIC_FREED 0xDEADF4EEu

typedef struct Header {
    u32 magic;
    u32 pad;
    size_t size;
} Header;

static int g_outstanding;
static int g_corruptions;

int test_alloc_outstanding(void) {
    return g_outstanding;
}

int test_alloc_corruptions(void) {
    return g_corruptions;
}

void *mem_alloc(size_t size) {
    u8 *raw = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(Header) + GUARD + size + GUARD);
    if (!raw) return NULL;
    Header *h = (Header *)raw;
    h->magic = MAGIC_LIVE;
    h->size = size;
    memset(raw + sizeof(Header), GUARD_BYTE, GUARD);
    memset(raw + sizeof(Header) + GUARD + size, GUARD_BYTE, GUARD);
    g_outstanding++;
    return raw + sizeof(Header) + GUARD;
}

void mem_free(void *p) {
    if (!p) return;
    u8 *user = p;
    u8 *raw = user - GUARD - sizeof(Header);
    Header *h = (Header *)raw;
    if (h->magic != MAGIC_LIVE) {
        g_corruptions++;
        printf("    MEMORY: free of a block that is not live (double free or bad pointer)\n");
        return;
    }
    for (size_t i = 0; i < GUARD; i++) {
        if (user[-1 - (ptrdiff_t)i] != GUARD_BYTE || user[h->size + i] != GUARD_BYTE) {
            g_corruptions++;
            printf("    MEMORY: write outside a %u-byte block\n", (unsigned)h->size);
            break;
        }
    }
    h->magic = MAGIC_FREED;
    g_outstanding--;
    HeapFree(GetProcessHeap(), 0, raw);
}
