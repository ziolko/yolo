// Program runtime: what the program needs from the system.
// A program is LLVM IR text from the compiler compiled together with this file (tools/compile.js).
//
// Runs the program's main; exit code 1 after a failure of the main task. Files, processes,
// sockets, and input and output for the std/* modules are host_* functions.
//
// The program heap is an area reserved at a fixed address. A reference
// is the address of an object (64 bits). Object: reference count, type number, then fields or the
// array length and elements from byte 16. Allocating and freeing blocks is here; the compiler
// knows the field layout, so creating structs and type destructors are in the program.
// A failure is a C++ exception: the program's protected blocks and the loop below catch it.
#include <charconv>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <cmath>
#include <string>
#include <termios.h>
#include <functional>
#include <map>
#include <thread>
#ifdef __APPLE__
#include <sys/event.h>
#endif
#include <chrono>
#include <deque>
#include <condition_variable>
#include <mutex>
#include <unordered_map>
#include <unordered_set>
#include <algorithm>
#include <atomic>
#include <vector>
#include <arpa/inet.h>
#include <dirent.h>
#include <dlfcn.h>
#include <unwind.h>
#include <fcntl.h>
#include <limits.h>
#include <netdb.h>
#include <cerrno>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#include <malloc/malloc.h>
#include <libkern/OSCacheControl.h>
#include <dispatch/dispatch.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <libproc.h>
#include <servers/bootstrap.h>
#include <Network/Network.h>
#include <Security/Security.h>
#include <AudioToolbox/AudioToolbox.h>
#endif
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <sys/mman.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#include <pwd.h>

#ifdef LANG_HEAP_AT
// Only for examining the program with ThreadSanitizer, which occupies the usual address: program
// memory elsewhere and smaller; addresses in the program text must be rewritten.
static char *const heap = (char *)LANG_HEAP_AT;
static const uint64_t heapSize = 1ULL << 30;
#else
static char *const heap = (char *)0x200000000000ULL;
// This many addresses are reserved; the system allocates memory only for pages
// the program touches.
static const uint64_t heapSize = 1ULL << 38;
#endif
static const size_t stackSize = 512ULL << 20;
// Below this distance from the start of the area the stack ends: thread state and room
// for reporting the failure and unwinding the stack (the compiler knows the same number).
static const size_t stackFloor = (1 << 20) + 4096;  // for documentation only: the program checks it

struct Panic {};

// A reference to a program object: its address in memory; nullptr means no object.
typedef char *Ref;

// From the program: start, the poisoning-freed-memory mode and destructors by type number.
#ifdef LANG_MANY
// Many programs in one executable (tools/test.js: all tests at once,
// because the system takes long to check every new executable on its first run).
// Each program's names have their own prefix; the LANG_PROGRAM variable selects
// the program at start and then these three are set.
static void (*lang_init)() = nullptr;
static int32_t lang_check = 0;
static void (*const *lang_drops)(Ref) = nullptr;
#else
extern "C" {
void lang_init();
extern const int32_t lang_check;
extern void (*const lang_drops[])(Ref);
}
#endif

// Program thread state. The stack of each such thread takes stackSize bytes at an
// address divisible by stackSize, and the state lies at the very start of that area:
// both the program and the runtime find it by clearing the low bits of the frame address. A plain
// thread-local variable would cost a call on every memory allocation (measured: +14%
// of the compiler's compile time).
struct ThreadState {
  Ref lists[96];                // free blocks by size; the compiler knows this layout
  Ref *pending;                 // objects waiting to be freed
  uint32_t pendingCount;
  uint32_t pendingRoom;
  int32_t draining;
  char *chunkAt;                // the heap chunk the thread takes new blocks from
  char *chunkEnd;
  struct Worker *worker;        // this thread's queue and waiting
  // From address 1024 lie the program's task queue variables (the compiler knows this place).
};
static_assert(sizeof(ThreadState) <= 1024, "thread state does not fit before the program variables");

static inline __attribute__((always_inline)) ThreadState *thread() {
  return (ThreadState *)((uintptr_t)__builtin_frame_address(0) & ~(uintptr_t)(stackSize - 1));
}

// End of the used part of the heap (from the start of program memory): threads take
// chunks from it and split them themselves.
static std::atomic<uint64_t> heapEnd{0};
// How much heap the program may use: as much memory as the computer has (set in main),
// or as much as given in LANG_HEAP_MB.
static uint64_t heapLimit = heapSize;
// Where the program's heap begins counting (with LANG_MANY, past what the compiler holds).
static uint64_t heapBase = 0;
static const uint64_t chunkSize = 1u << 20;

// A 32-bit word (count, type number, length, numeric field) and a reference field.
static inline int32_t &word(Ref ref, uint64_t offset) { return *(int32_t *)(ref + offset); }
static inline Ref &refAt(Ref ref, uint64_t offset) { return *(Ref *)(ref + offset); }

// A constant object from the program text (string, variant without fields): it lies in the program data,
// outside the heap. Nobody frees or changes it.
static inline bool constant(Ref ref) { return ref < heap || ref >= heap + heapSize; }

static uint32_t lengthOf(Ref ref) { return (uint32_t)word(ref, 8); }

// Block size: a multiple of 8 up to 512, then a power of two (the compiler computes the same
// for structs), and from bigBlock a multiple of bigBlock: a large array takes as much as it
// needs, not up to twice as much. Large blocks are not on the per-size lists,
// so they need not have sizes from a short list.
static const uint64_t bigBlock = 1u << 16;
static uint64_t rounded(uint64_t size) {
  if (size > bigBlock) return (size + bigBlock - 1) & ~(bigBlock - 1);
  uint64_t even = (size + 7) & ~7ull;
  return even > 512 ? 1ull << (64 - __builtin_clzll(even - 1)) : even;
}

// Head of the free list for a given size (only blocks smaller than bigBlock).
static inline uint32_t groupOf(uint64_t block) {
  return block > 512 ? (uint32_t)__builtin_ctzll(block) + 65 : (uint32_t)(block >> 3);
}

static Ref &listOf(uint64_t block) { return thread()->lists[groupOf(block)]; }

// Blocks of objects that threads shared (M246) go back to a pool common to all threads, not to
// the free list of the thread that freed them: otherwise a thread that makes values for others
// keeps taking new memory while the ones that drop them pile up free blocks. A thread
// gathers such blocks by size and hands them over 64 at a time; a thread whose own list
// is empty takes from the pool before taking new memory.
struct Pool {
  std::mutex lock;
  Ref head = nullptr;
  std::atomic<uint64_t> count{0};
};
static Pool pools[96];
static const uint32_t poolBatch = 64;
struct Outgoing {
  Ref head[96] = {};
  uint32_t count[96] = {};
};
static thread_local Outgoing outgoing;

// The text of the latest failure on this thread: a failed task's future keeps it, and
// recover() gives it (M325). await passes a failure on without a new text.
static thread_local std::string lastFailure;

static void handBack(uint32_t group, Ref block) {
  refAt(block, 0) = outgoing.head[group];
  outgoing.head[group] = block;
  if (++outgoing.count[group] < poolBatch) return;
  Ref first = outgoing.head[group];
  Ref last = first;
  while (refAt(last, 0)) last = refAt(last, 0);
  Pool &pool = pools[group];
  {
    std::lock_guard<std::mutex> hold(pool.lock);
    refAt(last, 0) = pool.head;
    pool.head = first;
    pool.count.fetch_add(outgoing.count[group], std::memory_order_relaxed);
  }
  outgoing.head[group] = nullptr;
  outgoing.count[group] = 0;
}

// Takes what the pool has of this size onto the thread's list; false when it has nothing.
static bool fromPool(uint32_t group) {
  Pool &pool = pools[group];
  if (pool.count.load(std::memory_order_relaxed) == 0) return false;
  Ref taken;
  {
    std::lock_guard<std::mutex> hold(pool.lock);
    taken = pool.head;
    pool.head = nullptr;
    pool.count.store(0, std::memory_order_relaxed);
  }
  if (!taken) return false;
  thread()->lists[group] = taken;
  return true;
}

// Three kinds of count (M246; the program code does the same, rt_keep and rt_free in
// llvm.yolo): exactly immortalCount (program constants and module constant values: nobody
// changes it), sharedCount + holders (objects that threads share: changed atomically, M246),
// or the holders (changed only by the thread the object belongs to).
static const uint32_t immortalCount = 0x40000000u;
static const uint32_t sharedCount = 0x20000000u;

// Only the thread that owns the object changes the count. The receiver of a
// message also reads it when it checks whether the sender still holds the value (Copier, M65): hence
// reads and writes without a lock, but such that a concurrent read is valid
// and gives the old or the new value. The program code does the same (rt_keep and rt_free).
static inline uint32_t countOf(Ref ref) { return (uint32_t)__atomic_load_n(&word(ref, 0), __ATOMIC_RELAXED); }
static inline void setCount(Ref ref, uint32_t count) { __atomic_store_n(&word(ref, 0), (int32_t)count, __ATOMIC_RELAXED); }

static inline void retain(Ref ref) {
  if (ref == nullptr) return;
  uint32_t count = countOf(ref);
  if (count & immortalCount) return;
  if (count & sharedCount) __atomic_fetch_add(&word(ref, 0), 1, __ATOMIC_RELAXED);
  else setCount(ref, count + 1);
}

// Large blocks (from bigBlock) are shared by all threads. On thread lists they
// would stay with whoever freed the block: a server that processed a large image at least once
// on each of 14 threads would hold 14 times the memory one request
// needs, until the heap ran out. Free blocks lie in a map start -> size,
// and neighbours merge: without this, after a few large tasks free memory would be
// cut into pieces too small for the next one. There are few large blocks, so the lock
// and the map cost nothing.
static std::mutex bigLock;
static std::map<Ref, uint64_t> bigFree;
static std::atomic<int64_t> bigFreeBytes{0};   // for heapReport

// A freed large block's pages go back to the system, and are counted again when the block
// is taken (M626). Not at once (M630): a program that frees a picture as large as its window
// with every frame and takes it again for the next made two system calls a frame for each,
// a tenth of a core for the app under a 3D tool. Freed pages wait (`warm`), and a thread
// that does nothing else gives back, once a second, those nobody took meanwhile.
static std::map<uintptr_t, uintptr_t> warm;      // freed and still the program's: start, end
static bool warmWatched = false;
static std::condition_variable warmChange;

static void advise(uintptr_t from, uintptr_t to, bool taken) {
  if (to <= from) return;
#ifdef __APPLE__
  madvise((void *)from, to - from, taken ? MADV_FREE_REUSE : MADV_FREE_REUSABLE);
#else
  if (!taken) madvise((void *)from, to - from, MADV_FREE);
#endif
}

static void *coolPages(void *) {
  std::unique_lock<std::mutex> hold(bigLock);
  for (;;) {
    warmChange.wait(hold, [] { return !warm.empty(); });
    hold.unlock();
    sleep(1);
    hold.lock();
    for (auto &range : warm) advise(range.first, range.second, false);
    warm.clear();
  }
  return nullptr;
}

// With bigLock held.
static void bigPages(Ref at, uint64_t block, bool taken) {
  if (lang_check) return;
  static const uintptr_t page = (uintptr_t)sysconf(_SC_PAGESIZE);
  if (!taken) {
    // Whole pages of the block alone.
    uintptr_t from = ((uintptr_t)at + page - 1) & ~(page - 1), to = ((uintptr_t)at + block) & ~(page - 1);
    if (to <= from) return;
    auto next = warm.lower_bound(from);
    if (next != warm.end() && next->first == to) { to = next->second; next = warm.erase(next); }
    if (next != warm.begin() && std::prev(next)->second == from) std::prev(next)->second = to;
    else warm[from] = to;
    if (!warmWatched) {
      warmWatched = true;
      pthread_attr_t small;
      pthread_attr_init(&small);
      pthread_attr_setstacksize(&small, 65536);
      pthread_attr_setdetachstate(&small, PTHREAD_CREATE_DETACHED);
      pthread_t cooler;
      if (pthread_create(&cooler, &small, coolPages, nullptr) != 0) warmWatched = false;
      pthread_attr_destroy(&small);
    }
    // Nobody gives them back later: now.
    if (!warmWatched) { advise(from, to, false); warm.erase(from); }
    warmChange.notify_one();
    return;
  }
  // Every page the block touches: those still warm are the program's as they are, the others
  // were given back and are counted again.
  uintptr_t from = (uintptr_t)at & ~(page - 1), to = ((uintptr_t)at + block + page - 1) & ~(page - 1);
  auto range = warm.upper_bound(from);
  if (range != warm.begin() && std::prev(range)->second > from) --range;
  uintptr_t cold = from;
  while (range != warm.end() && range->first < to) {
    uintptr_t start = range->first, end = range->second;
    advise(cold, std::min(start, to), true);
    cold = std::max(cold, std::min(end, to));
    range = warm.erase(range);
    if (start < from) warm[start] = from;
    if (end > to) { warm[to] = end; break; }
  }
  advise(cold, to, true);
}

// Free space for a block of size block (a multiple of bigBlock): the first free
// range that fits it; the rest of the range stays free. nullptr when there is none.
static Ref takeBig(uint64_t block) {
  std::lock_guard<std::mutex> hold(bigLock);
  for (auto range = bigFree.begin(); range != bigFree.end(); ++range) {
    if (range->second < block) continue;
    Ref at = range->first;
    uint64_t rest = range->second - block;
    bigFree.erase(range);
    if (rest) bigFree[at + block] = rest;
    bigFreeBytes.fetch_sub((int64_t)block, std::memory_order_relaxed);
    bigPages(at, block, true);
    return at;
  }
  return nullptr;
}

// Returns a block; merges it with free neighbours.
static void giveBig(Ref at, uint64_t block) {
  bigFreeBytes.fetch_add((int64_t)block, std::memory_order_relaxed);
  std::lock_guard<std::mutex> hold(bigLock);
  bigPages(at, block, false);
  auto next = bigFree.lower_bound(at);
  if (next != bigFree.end() && at + block == next->first) {
    block += next->second;
    next = bigFree.erase(next);
  }
  if (next != bigFree.begin()) {
    auto before = std::prev(next);
    if (before->first + before->second == at) {
      before->second += block;
      return;
    }
  }
  bigFree[at] = block;
}

// A new heap chunk of this size; nullptr when the heap has reached its limit.
static Ref grow(uint64_t size) {
  uint64_t start = heapEnd.load();
  while (start + size <= heapLimit) {
    if (heapEnd.compare_exchange_weak(start, start + size)) return heap + start;
  }
  return nullptr;
}

extern "C" {
// A new block from the heap chunk owned by the current thread; when the chunk runs out,
// the thread takes the next one from the shared heap.
Ref lang_fresh(int32_t block) {
  uint64_t size = (uint32_t)block;
  ThreadState *mine = thread();
  // Blocks that threads gave back (M246): the list was empty, so it takes them all.
  if (size < bigBlock && fromPool(groupOf(size))) {
    Ref &list = mine->lists[groupOf(size)];
    Ref at = list;
    list = refAt(at, 0);
    return at;
  }
  if (mine->chunkAt + size > mine->chunkEnd) {
    Ref start = grow(chunkSize);
    // The heap has reached its limit: a chunk from free large blocks.
    if (!start) start = takeBig(chunkSize);
    if (!start) {
      fflush(stdout);
      fprintf(stderr, "panic: the program ran out of memory (%llu MB)\n", (unsigned long long)((heapLimit - heapBase) >> 20));
      _exit(1);
    }
    mine->chunkAt = start;
    mine->chunkEnd = start + chunkSize;
  }
  Ref at = mine->chunkAt;
  mine->chunkAt += size;
  return at;
}

// A new large block (from bigBlock) outside thread chunks. When a program array does not
// fit, it is a task failure, not the end of the program (M85): the heap stays untouched,
// so the rest of the program keeps running, and the interrupted task returns its memory (M84).
static Ref freshBig(uint64_t block, bool canFail) {
  Ref at = grow(block);
  if (at) return at;
  if (!canFail) {
    fflush(stdout);
    fprintf(stderr, "panic: the program ran out of memory (%llu MB)\n", (unsigned long long)((heapLimit - heapBase) >> 20));
    _exit(1);
  }
  printf("panic: out of memory for a block of %llu MB (heap: %llu MB)\n", (unsigned long long)(block >> 20), (unsigned long long)((heapLimit - heapBase) >> 20));
  fflush(stdout);
  char why[96];
  snprintf(why, sizeof why, "out of memory for a block of %llu MB (heap: %llu MB)", (unsigned long long)(block >> 20), (unsigned long long)((heapLimit - heapBase) >> 20));
  lastFailure = why;
  fprintf(stderr, "panic: out of memory for a block of %llu MB (heap: %llu MB)\n", (unsigned long long)(block >> 20), (unsigned long long)((heapLimit - heapBase) >> 20));
  throw Panic();
}

// What the large blocks in use add up to, by size (a power of two and up to the next): how
// many and their bytes. For heapReport: what a program that holds much memory holds (M625).
static std::atomic<int64_t> bigHeld[48], bigHeldBytes[48];
static inline int bigGroup(uint64_t block) { return 63 - __builtin_clzll(block); }
static inline void bigCount(uint64_t block, int64_t way) {
  bigHeld[bigGroup(block)].fetch_add(way, std::memory_order_relaxed);
  bigHeldBytes[bigGroup(block)].fetch_add(way * (int64_t)block, std::memory_order_relaxed);
}

// SIGUSR1: the heap's size and its large blocks, written to /tmp/yolo-heap-PID.txt. What
// is not in large blocks is in the threads' chunks: small objects, in use or free.
static void heapReport(int) {
  char name[64], line[160];
  snprintf(name, sizeof name, "/tmp/yolo-heap-%d.txt", (int)getpid());
  int out = open(name, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (out < 0) return;
  int64_t all = 0;
  for (int g = 0; g < 48; g++) all += bigHeldBytes[g].load();
  int n = snprintf(line, sizeof line, "heap %llu KB, in large blocks %lld KB, free for large blocks %lld KB\n", (unsigned long long)((heapEnd.load() - heapBase) >> 10), (long long)(all >> 10), (long long)(bigFreeBytes.load() >> 10));
  (void)!write(out, line, n);
  for (int g = 0; g < 48; g++) {
    if (!bigHeld[g].load()) continue;
    n = snprintf(line, sizeof line, "from %llu KB: %lld blocks, %lld KB\n", (unsigned long long)((1ull << g) >> 10), (long long)bigHeld[g].load(), (long long)(bigHeldBytes[g].load() >> 10));
    (void)!write(out, line, n);
  }
  close(out);
}

// canFail: no memory for a large block is a failure (only arrays created by the program).
static Ref allocate(uint64_t size, bool canFail = false) {
  uint64_t block = rounded(size);
  if (block >= bigBlock) {
    Ref at = takeBig(block);
    if (!at) at = freshBig(block, canFail && block > chunkSize);
    bigCount(block, 1);
    return at;
  }
  Ref &list = listOf(block);
  Ref at = list;
  if (at) list = refAt(at, 0);
  else at = lang_fresh((int32_t)block);
  return at;
}

void lang_dealloc(Ref at, int64_t size) {
  uint64_t block = rounded((uint64_t)size);
  if (lang_check) memset(at, 0xDD, block);
  if (block >= bigBlock) {
    // Its pages go back to the system (giveBig). In check mode the poisoning stays, which
    // shows a use after free.
    bigCount(block, -1);
    giveBig(at, block);
    return;
  }
  Ref &list = listOf(block);
  refAt(at, 0) = list;
  list = at;
}

// The bytes of an object's block (before rounding): a struct's size from its shape, an
// array's from its length and element size.
static const int32_t *shapeOf(Ref ref);
static uint64_t blockBytes(Ref ref) {
  const int32_t *shape = shapeOf(ref);
  if (shape[0] == 2) return (uint64_t)(uint32_t)word(ref, 8) * (uint32_t)shape[1] + 16;
  return (uint32_t)shape[1];
}

// Frees an object whose count dropped to zero, together with everything that thereby
// also loses its last reference. Without recursion: the object goes onto the pending list,
// and a loop takes them off one by one and calls the destructor of its type. The destructor,
// releasing fields, calls lang_drop again, which then only appends to the list. Otherwise
// a long list or a deep tree would overflow the stack while freeing.
void lang_drop(Ref at) {
  // An object shared by threads comes here for every release: one holder less, and only
  // the last one frees it. Acquire-release: what other threads wrote before letting go of
  // it is seen by the one that frees.
  if (__builtin_expect(((uint32_t)word(at, 0) & sharedCount) != 0, 0) &&
      __atomic_sub_fetch(&word(at, 0), 1, __ATOMIC_ACQ_REL) != (int32_t)sharedCount) return;
  ThreadState *mine = thread();
  if (mine->pendingCount == mine->pendingRoom) {
    mine->pendingRoom = mine->pendingRoom ? mine->pendingRoom * 2 : 1024;
    mine->pending = (Ref *)realloc(mine->pending, mine->pendingRoom * sizeof(Ref));
  }
  mine->pending[mine->pendingCount++] = at;
  if (mine->draining) return;
  mine->draining = 1;
  while (mine->pendingCount) {
    Ref one = mine->pending[--mine->pendingCount];
    if (__builtin_expect(((uint32_t)word(one, 0) & sharedCount) != 0, 0)) {
      // Its block goes to the common pool: it is at the head of its list after the drop.
      uint64_t block = rounded(blockBytes(one));
      lang_drops[word(one, 4)](one);
      if (block < bigBlock) {
        Ref &list = listOf(block);
        if (list == one) {
          list = refAt(one, 0);
          handBack(groupOf(block), one);
        }
      }
      continue;
    }
    lang_drops[word(one, 4)](one);
  }
  mine->draining = 0;
  // A long list (a big tree was freed) is not kept for the next time: one for every
  // thread stayed for good after compiling, megabytes together (M624).
  if (mine->pendingRoom > 8192) {
    free(mine->pending);
    mine->pending = nullptr;
    mine->pendingRoom = 0;
  }
}

// A release left one holder: a "shared" flag of level 2 (a second counted holder,
// M137) no longer holds. Level 1 stays: a constant, or a value an earlier read still sees.
// A negative offset is a Vector's (M336): the flag is the top 2 bits of the word there,
// below them the size.
static const int32_t *flagAt = nullptr;  // offset of the "shared" flag in an object of the type, or 0
static const uint32_t sizeBits = 0x3FFFFFFF;
void lang_lone(Ref ref) {
  if (flagAt == nullptr) return;
  int32_t at = flagAt[word(ref, 4)];
  if (at == 0) return;
  int32_t *flag = &word(ref, (uint32_t)(at < 0 ? -at : at));
  int32_t now = __atomic_load_n(flag, __ATOMIC_RELAXED);
  if (at > 0 && now == 2) __atomic_store_n(flag, 0, __ATOMIC_RELAXED);
  if (at < 0 && ((uint32_t)now >> 30) == 2) __atomic_store_n(flag, (int32_t)((uint32_t)now & sizeBits), __ATOMIC_RELAXED);
}

// The flag's word in an object of a type with one, and the word with level 1.
static int32_t &flagWord(Ref ref, int32_t at) { return word(ref, (uint32_t)(at < 0 ? -at : at)); }
static int32_t flagOne(int32_t at, int32_t now) { return at < 0 ? (int32_t)(((uint32_t)now & sizeBits) | (1u << 30)) : 1; }

void lang_release(Ref ref) {
  if (ref == nullptr) return;
  uint32_t count = countOf(ref);
  if (count & immortalCount) return;
  if (count & sharedCount) { lang_drop(ref); return; }
  setCount(ref, count - 1);
  if (count == 1) lang_drop(ref);
  else if (count == 2) lang_lone(ref);
}

// A new array with zeroed elements; size is the element size in bytes.
Ref lang_array(int32_t count, int32_t size, int32_t type) {
  uint64_t bytes = (uint64_t)(uint32_t)count * (uint32_t)size;
  Ref at = allocate(bytes + 16, true);
  word(at, 0) = 1;
  word(at, 4) = type;
  word(at, 8) = count;
  word(at, 12) = 0;
  memset(at + 16, 0, bytes);
  return at;
}

// Copies count elements from array from (from index j) to array to (from index i).
void lang_copy(Ref to, int32_t i, Ref from, int32_t j, int32_t count, int32_t size) {
  // A write to a constant object would be a compiler bug; check mode catches it.
  if (lang_check && constant(to)) __builtin_trap();
  uint64_t step = (uint32_t)size;
  memmove(to + 16 + (uint32_t)i * step, from + 16 + (uint32_t)j * step, (uint32_t)count * step);
}

// Whether two byte arrays (strings) of the same length have the same bytes (M437):
// memcmp, which reads many bytes at a time, in place of a loop over them.
int32_t lang_same_bytes(Ref a, Ref b) {
  return memcmp(a + 16, b + 16, lengthOf(a)) == 0;
}

// The hash of a byte array (a string), worked out once and kept in the free word at
// byte 12 of its header (M437), as Java and Python keep a string's hash: the bytes of a
// String or Bytes never change once made (a write goes to a fresh array, whose word is
// zero; rtBytesSet clears it). 32 bits are kept, the lowest set: 0 means not yet. A
// constant is never written, and its hash is worked out each time. The hash itself is
// FNV-1a over the bytes, eight at a time folded in.
int64_t lang_hash_bytes(Ref a) {
  uint32_t kept = (uint32_t)__atomic_load_n(&word(a, 12), __ATOMIC_RELAXED);
  if (kept != 0) return kept;
  uint32_t n = lengthOf(a);
  const uint8_t *p = (const uint8_t *)(a + 16);
  uint64_t h = 0xcbf29ce484222325ULL;
  uint32_t i = 0;
  for (; i + 8 <= n; i += 8) {
    uint64_t w;
    memcpy(&w, p + i, 8);
    h = (h ^ w) * 0x100000001b3ULL;
    h ^= h >> 29;
  }
  for (; i < n; i++) h = (h ^ p[i]) * 0x100000001b3ULL;
  h ^= n;
  h ^= h >> 32;
  uint32_t made = ((uint32_t)h) | 1;
  if (!constant(a)) __atomic_store_n(&word(a, 12), (int32_t)made, __ATOMIC_RELAXED);
  return made;
}

// The same for arrays with references in elements: copied ones gain a reference,
// overwritten ones lose it. The reference offsets in an element come from the array's type description.
static const int32_t *shapeOf(Ref ref);
void lang_copy_refs(Ref to, int32_t i, Ref from, int32_t j, int32_t count, int32_t size) {
  const int32_t *shape = shapeOf(from);
  uint64_t step = (uint32_t)size;
  for (int32_t k = 0; k < count; k++)
    for (int32_t r = 0; r < shape[2]; r++) retain(refAt(from, 16 + (uint32_t)(j + k) * step + (uint32_t)shape[3 + r]));
  for (int32_t k = 0; k < count; k++)
    for (int32_t r = 0; r < shape[2]; r++) lang_release(refAt(to, 16 + (uint32_t)(i + k) * step + (uint32_t)shape[3 + r]));
  lang_copy(to, i, from, j, count, size);
}

// The same from an array dropped right after (append! growing into a larger one):
// when the array has no other holder its references go along as they are, with no
// count changed and no element touched, and its slots are emptied for the drop.
void lang_move_refs(Ref to, int32_t i, Ref from, int32_t j, int32_t count, int32_t size) {
  if (countOf(from) != 1) { lang_copy_refs(to, i, from, j, count, size); return; }
  if (lang_check && constant(to)) __builtin_trap();
  uint64_t step = (uint32_t)size;
  memmove(to + 16 + (uint32_t)i * step, from + 16 + (uint32_t)j * step, (uint32_t)count * step);
  memset(from + 16 + (uint32_t)j * step, 0, (uint32_t)count * step);
}

void host_print(Ref ref) {
  // The whole line at once: another thread cannot write into its middle.
  flockfile(stdout);
  fwrite(ref + 16, 1, lengthOf(ref), stdout);
  fputc('\n', stdout);
  funlockfile(stdout);
}

// Where a failure happened (M190): the program's functions on the stack, innermost
// first, on standard error. The compiler gives each function a label made of its name
// (f.<label>) and a table of labels with names (lang_func_names); the runtime's own
// functions and the array operations (box:...) are passed over. A function the optimizer
// put inside its caller does not show. LANG_TRACE=0 turns the report off.
static void *traceSymbol(const char *name);

static std::string funcNameOf(const std::string &label) {
  static std::map<std::string, std::string> names;
  static bool read = false;
  if (!read) {
    read = true;
    const char *at = (const char *)traceSymbol("func_names");
    while (at && *at) {
      const char *tab = strchr(at, '\t');
      const char *end = tab ? strchr(tab, '\n') : nullptr;
      if (!end) break;
      names[std::string(at, tab - at)] = std::string(tab + 1, end - tab - 1);
      at = end + 1;
    }
  }
  auto found = names.find(label);
  return found == names.end() ? "" : found->second;
}

// A name as the compiler keeps it, for people: "f:module:name<...>" is a function,
// "module:type::m:N.method<...>" a method, "in:label:N" a closure inside a function,
// "t:module:name" a test block (M459).
static std::string shownName(const std::string &name, int depth = 0) {
  if (name.compare(0, 2, "t:") == 0) {
    size_t colon = name.find(':', 2);
    if (colon != std::string::npos) return "test \"" + name.substr(colon + 1) + "\" (" + name.substr(2, colon - 2) + ")";
  }
  if (name.compare(0, 3, "in:") == 0 && depth < 4) {
    size_t end = name.find(':', 3);
    std::string outer = funcNameOf(name.substr(3, end == std::string::npos ? end : end - 3));
    // A test block runs as the closure of its task: the test is the place.
    if (outer.compare(0, 2, "t:") == 0) return shownName(outer, depth + 1);
    return "a closure in " + (outer.empty() ? name : shownName(outer, depth + 1));
  }
  size_t method = name.find("::m:");
  if (method != std::string::npos) {
    std::string owner = name.substr(0, method);
    size_t dot = name.find('.', method);
    std::string rest = dot == std::string::npos ? "" : name.substr(dot + 1);
    rest = rest.substr(0, rest.find('<'));
    std::string module = owner.substr(0, owner.find(':'));
    std::string type = owner.substr(owner.find(':') + 1);
    type = type.substr(0, type.find('<'));
    type = type.substr(type.rfind(':') + 1);
    return type + "." + rest + " (" + module + ")";
  }
  if (name.compare(0, 2, "f:") == 0) {
    std::string rest = name.substr(2, name.find('<') == std::string::npos ? std::string::npos : name.find('<') - 2);
    size_t colon = rest.rfind(':');
    if (colon == std::string::npos) return rest;
    return rest.substr(colon + 1) + " (" + rest.substr(0, colon) + ")";
  }
  return "";
}

struct TraceState { int shown; };

static _Unwind_Reason_Code traceFrame(struct _Unwind_Context *context, void *raw) {
  TraceState *state = (TraceState *)raw;
  Dl_info info;
  void *at = (void *)(_Unwind_GetIP(context) - 1);
  if (!dladdr(at, &info) || !info.dli_sname) return _URC_NO_REASON;
  const char *symbol = info.dli_sname;
  if (*symbol == '_') symbol++;
  const char *mark = strstr(symbol, "f.");
  if (!mark || (mark != symbol && mark[-1] != '_')) return _URC_NO_REASON;
  std::string name = funcNameOf(mark + 2);
  // The functions that only report a failure are not where it happened.
  if (name.compare(0, 19, "f:std/prelude:panic") == 0 && state->shown == 0) return _URC_NO_REASON;
  std::string shown = name.empty() ? std::string(symbol) : shownName(name);
  if (shown.empty()) return _URC_NO_REASON;
  fprintf(stderr, "  in %s\n", shown.c_str());
  return ++state->shown < 40 ? _URC_NO_REASON : _URC_END_OF_STACK;
}

static void trace() {
  const char *wanted = getenv("LANG_TRACE");
  if (wanted && wanted[0] == '0') return;
  TraceState state = {0};
  _Unwind_Backtrace(traceFrame, &state);
}

// --- LANG_COPIES=1: where the program copies whole values (M217) ---

// The compiler calls host_copied(object, n) from the code that copies an array for a
// change (n: how many elements it copied) or an object (n = -1), and from the code that
// sets an object's shared flag (n = -2 or -3, M239). With LANG_COPIES set, the first
// program functions on the stack name each place; a copy is reported with the place
// where the copied value got its flag: there it got the second holder that made the
// change copy. Without LANG_COPIES the call only returns.
static const bool copiesWanted = getenv("LANG_COPIES") && getenv("LANG_COPIES")[0] != '0';

struct CopySite { uint64_t arrays = 0, elements = 0, objects = 0; };
static std::mutex copiesLock;
// Copy place -> place where the value got its flag -> counts; places as raw return addresses.
static std::unordered_map<std::string, std::unordered_map<std::string, CopySite>> rawCopySites;

// Where an object got its flag: the raw return addresses (named only when reported) and
// the object's type number, so that an object that later lives at the same address and
// got its flag some other way is not taken for it.
static const int sharedDepth = 24;
struct SharedAt { uint32_t type; int count; void *at[sharedDepth]; };
static std::unordered_map<Ref, SharedAt> sharedAt;
// The array that append or set (without !) is about to copy, on this thread.
static thread_local Ref pureCopy = nullptr;
// While an object is copied (-5 .. -1): where it got its flag, for the fields it flags.
static thread_local bool inheriting = false;
static thread_local SharedAt inherited;


// The name a program function is shown with, or "" for code that is not the program's.
static std::string programName(void *at) {
  Dl_info info;
  if (!dladdr(at, &info) || !info.dli_sname) return "";
  const char *symbol = info.dli_sname;
  if (*symbol == '_') symbol++;
  const char *mark = strstr(symbol, "f.");
  if (!mark || (mark != symbol && mark[-1] != '_')) return "";
  return shownName(funcNameOf(mark + 2));
}

static _Unwind_Reason_Code sharedFrame(struct _Unwind_Context *context, void *raw) {
  SharedAt *state = (SharedAt *)raw;
  state->at[state->count++] = (void *)(_Unwind_GetIP(context) - 1);
  return state->count < sharedDepth ? _URC_NO_REASON : _URC_END_OF_STACK;
}

static std::string rawPlace(const SharedAt &noted) { return std::string((const char *)noted.at, noted.count * sizeof(void *)); }

static uint32_t typeOf(Ref object) { return object ? *(uint32_t *)(object + 4) : 0; }

// The first program functions among the return addresses noted when a flag was set.
static std::string sharedPlace(const SharedAt &noted) {
  std::string where;
  int shown = 0;
  for (int i = 0; i < noted.count && shown < 3; i++) {
    std::string one = programName(noted.at[i]);
    if (one.empty()) continue;
    where += (shown++ == 0 ? "" : "  <-  ") + one;
  }
  return where.empty() ? "(outside the program's functions)" : where;
}

int64_t host_copied(Ref object, int64_t n) {
  // An empty array (the constant []) copies nothing: its first change is no cost to show.
  if (!copiesWanted || n == 0) return 0;
  // append or set (without !) copies this array next: a changed copy the code asked for.
  if (n == -4) { pureCopy = object; return 0; }
  if (n == -5) {
    std::lock_guard<std::mutex> hold(copiesLock);
    auto found = sharedAt.find(object);
    inheriting = found != sharedAt.end() && found->second.type == typeOf(object);
    if (inheriting) inherited = found->second;
    return 0;
  }
  if (n <= -2 && inheriting) {
    // A field of an object being copied: it got its second holder where the object did.
    std::lock_guard<std::mutex> hold(copiesLock);
    SharedAt noted = inherited;
    noted.type = typeOf(object);
    sharedAt[object] = noted;
    return 0;
  }
  if (n <= -2) {
    SharedAt noted;
    noted.type = typeOf(object);
    noted.count = 0;
    _Unwind_Backtrace(sharedFrame, &noted);
    std::lock_guard<std::mutex> hold(copiesLock);
    sharedAt[object] = noted;
    return 0;
  }
  inheriting = false;
  // Places are kept as raw return addresses and named once, in the report: a copy costs
  // a walk of the stack, not a lookup of every name on it.
  SharedAt here;
  here.count = 0;
  _Unwind_Backtrace(sharedFrame, &here);
  std::lock_guard<std::mutex> hold(copiesLock);
  auto found = sharedAt.find(object);
  std::string from = object == pureCopy ? "#pure" : sharedAt.empty() ? "#untold"
    : found == sharedAt.end() || found->second.type != typeOf(object) ? "#unknown" : "@" + rawPlace(found->second);
  pureCopy = nullptr;
  CopySite &site = rawCopySites[rawPlace(here)][from];
  if (n < 0) site.objects++;
  else { site.arrays++; site.elements += (uint64_t)n; }
  return 0;
}

// A place named: the first program functions among its return addresses.
static std::string namedPlace(const std::string &raw) {
  SharedAt noted;
  noted.count = (int)(raw.size() / sizeof(void *));
  memcpy(noted.at, raw.data(), raw.size());
  return sharedPlace(noted);
}

static std::string namedFrom(const std::string &from) {
  if (from == "#pure") return "(none: append or set without ! copies a value another holder still uses)";
  if (from == "#untold") return "(not noted: build the program with --copies to see where)";
  if (from == "#unknown") return "(flag set where it is not noted)";
  return namedPlace(from.substr(1));
}

// --- LANG_COUNTS=1: which functions count up references (M255) ---

// A program built with --counts calls host_counted(function, why) at each count up it
// makes, why being a constant string with the reason (M259); with LANG_COUNTS set, the
// counts are kept by function and reason and reported at the end, one line each
// ("count", the number, the function, the reason), most first. The table is open
// addressing without locks: actors on other threads count too. A slot is claimed by its
// reason (each function has its own reason constants), then gets its function.
static const bool countsWanted = getenv("LANG_COUNTS") && getenv("LANG_COUNTS")[0] != '0';
static const size_t countSlots = 1 << 16;
struct CountSlot { std::atomic<const char *> why; std::atomic<void *> function; std::atomic<uint64_t> n; };
static CountSlot countTable[countSlots];

void host_counted(void *function, const char *why) {
  if (!countsWanted) return;
  size_t at = ((uintptr_t)why >> 3) & (countSlots - 1);
  for (size_t tried = 0; tried < countSlots; tried++, at = (at + 1) & (countSlots - 1)) {
    const char *here = countTable[at].why.load(std::memory_order_relaxed);
    if (here == nullptr) {
      const char *none = nullptr;
      if (countTable[at].why.compare_exchange_strong(none, why)) {
        countTable[at].function.store(function);
        here = why;
      } else {
        here = none;
      }
    }
    if (here == why) {
      countTable[at].n.fetch_add(1, std::memory_order_relaxed);
      return;
    }
  }
}

static void reportCounts() {
  if (!countsWanted) return;
  std::map<std::string, uint64_t> byName;
  for (size_t at = 0; at < countSlots; at++) {
    const char *why = countTable[at].why.load();
    void *function = countTable[at].function.load();
    if (!why || !function) continue;
    std::string name = programName(function);
    // Functions the compiler makes (box:..., clone:...) have no name in the program.
    if (name.empty()) {
      Dl_info info;
      const char *label = dladdr(function, &info) && info.dli_sname ? info.dli_sname : "?";
      name = funcNameOf(std::string(label).substr(std::string(label).find("f.") == std::string::npos ? 0 : std::string(label).find("f.") + 2));
      if (name.empty()) name = label;
    }
    byName[name + "\t" + why] += countTable[at].n.load();
  }
  std::vector<std::pair<uint64_t, std::string>> sorted;
  for (auto &one : byName) sorted.push_back({one.second, one.first});
  std::sort(sorted.rbegin(), sorted.rend());
  for (auto &one : sorted) fprintf(stderr, "count\t%llu\t%s\n", (unsigned long long)one.first, one.second.c_str());
}

static void reportCopies() {
  reportCounts();
  if (!copiesWanted) return;
  std::lock_guard<std::mutex> hold(copiesLock);
  // Raw places named, and the counts of places with the same name added up.
  std::map<std::string, std::map<std::string, CopySite>> copySites;
  std::unordered_map<std::string, std::string> names;
  auto named = [&](const std::string &raw, bool from) -> const std::string & {
    auto found = names.find(raw);
    if (found != names.end()) return found->second;
    return names[raw] = from ? namedFrom(raw) : namedPlace(raw);
  };
  for (auto &one : rawCopySites) {
    std::string where = named(one.first, false);
    for (auto &from : one.second) {
      CopySite &site = copySites[where][named(from.first, true)];
      site.arrays += from.second.arrays; site.elements += from.second.elements; site.objects += from.second.objects;
    }
  }
  // LANG_COPIES=all: every place, one line each (arrays, elements, objects, where, then the
  // holder places), tab-separated (M240).
  if (strcmp(getenv("LANG_COPIES"), "all") == 0) {
    for (auto &one : copySites) {
      for (auto &from : one.second) {
        fprintf(stderr, "copy\t%llu\t%llu\t%llu\t%s\t%s\n", (unsigned long long)from.second.arrays,
          (unsigned long long)from.second.elements, (unsigned long long)from.second.objects, one.first.c_str(), from.first.c_str());
      }
    }
    return;
  }
  // Elements weigh what an object of a few fields does.
  auto weight = [](const CopySite &s) { return s.elements + 4 * s.objects; };
  struct Place { std::string where; CopySite all; std::vector<std::pair<std::string, CopySite>> from; };
  std::vector<Place> places;
  uint64_t arrays = 0, elements = 0, objects = 0;
  for (auto &one : copySites) {
    Place place{one.first, {}, {}};
    for (auto &from : one.second) {
      place.all.arrays += from.second.arrays; place.all.elements += from.second.elements; place.all.objects += from.second.objects;
      place.from.push_back(from);
    }
    std::sort(place.from.begin(), place.from.end(), [&](const auto &a, const auto &b) { return weight(a.second) > weight(b.second); });
    arrays += place.all.arrays; elements += place.all.elements; objects += place.all.objects;
    places.push_back(place);
  }
  std::sort(places.begin(), places.end(), [&](const Place &a, const Place &b) { return weight(a.all) > weight(b.all); });
  fprintf(stderr, "copies (LANG_COPIES): %llu arrays with %llu elements, %llu objects, at %zu places\n",
    (unsigned long long)arrays, (unsigned long long)elements, (unsigned long long)objects, places.size());
  fprintf(stderr, "%10s %12s %10s  where (innermost first); under it: where the copied values got their second holder\n", "arrays", "elements", "objects");
  for (size_t i = 0; i < places.size() && i < 30; i++) {
    const CopySite &s = places[i].all;
    fprintf(stderr, "%10llu %12llu %10llu  %s\n", (unsigned long long)s.arrays, (unsigned long long)s.elements, (unsigned long long)s.objects, places[i].where.c_str());
    for (size_t k = 0; k < places[i].from.size() && k < 3; k++) {
      const CopySite &f = places[i].from[k].second;
      fprintf(stderr, "%10llu %12llu %10llu      shared in %s\n", (unsigned long long)f.arrays, (unsigned long long)f.elements, (unsigned long long)f.objects, places[i].from[k].first.c_str());
    }
  }
}

// Report at the moment of failure, before defer blocks.
void host_panic(Ref ref) {
  std::string text(ref + 16, lengthOf(ref));
  lastFailure = text;
  printf("panic: %s\n", text.c_str());
  fflush(stdout);
  fprintf(stderr, "panic: %s\n", text.c_str());
  trace();
  throw Panic();
}

// --- files and program arguments (programArgs, readFile, writeFile, exit) ---

static int programArgc = 0;
static char **programArgv = nullptr;
extern char **environ;

static std::string textOf(Ref ref) { return std::string(ref + 16, lengthOf(ref)); }

// A string or bytes as a program object (type 0: byte array).
static Ref bytesOf(const char *data, size_t size) {
  Ref out = lang_array((int32_t)size, 1, 0);
  memcpy(out + 16, data, size);
  return out;
}

// Program arguments without its name (type 2: array of strings).
Ref host_args() {
  int count = programArgc > 1 ? programArgc - 1 : 0;
  Ref out = lang_array(count, 8, 2);
  for (int k = 0; k < count; k++) refAt(out, 16 + (uint32_t)k * 8) = bytesOf(programArgv[k + 1], strlen(programArgv[k + 1]));
  return out;
}

// Decimal text of an Int (Int.toString, M141).
Ref host_int_text(int64_t n) {
  char text[24];
  auto made = std::to_chars(text, text + sizeof text, n);
  return bytesOf(text, made.ptr - text);
}

// Text of a Float given by its bits, finite and not zero (Float.toString, M141): the
// shortest digits that read back to the same number (std::to_chars), laid out as C25 says:
// always with a fractional part, an exponent from 10^21 and below 10^-6 (1e+21, 1.5e-7).
Ref host_float_text(int64_t bits) {
  double x;
  memcpy(&x, &bits, sizeof x);
  char sci[40];
  auto made = std::to_chars(sci, sci + sizeof sci - 1, fabs(x), std::chars_format::scientific);
  *made.ptr = 0;  // to_chars does not end the text; strtol below reads up to the end
  char digits[24];
  int size = 0;
  const char *at = sci;
  for (; at < made.ptr && *at != 'e'; at++) if (*at != '.') digits[size++] = *at;
  // The number is 0.d1d2...dsize * 10^n.
  int n = (int)strtol(at + 1, nullptr, 10) + 1;
  char out[64];
  int k = 0;
  if (x < 0) out[k++] = '-';
  if (size <= n && n <= 21) {
    memcpy(out + k, digits, size); k += size;
    for (int z = size; z < n; z++) out[k++] = '0';
    out[k++] = '.'; out[k++] = '0';
  } else if (0 < n && n <= 21) {
    memcpy(out + k, digits, n); k += n;
    out[k++] = '.';
    memcpy(out + k, digits + n, size - n); k += size - n;
  } else if (-6 < n && n <= 0) {
    out[k++] = '0'; out[k++] = '.';
    for (int z = 0; z < -n; z++) out[k++] = '0';
    memcpy(out + k, digits, size); k += size;
  } else {
    out[k++] = digits[0];
    if (size > 1) {
      out[k++] = '.';
      memcpy(out + k, digits + 1, size - 1); k += size - 1;
    }
    k += snprintf(out + k, sizeof out - k, "e%c%d", n - 1 < 0 ? '-' : '+', abs(n - 1));
  }
  return bytesOf(out, k);
}

// Bits of the Float nearest to a decimal number (String.toFloat, M141), ties to even;
// beyond the range infinity or zero. The text was checked against the syntax of a Float literal.
int64_t host_parse_float(Ref text) {
  uint32_t size = word(text, 8);
  char small[64];
  char *copy = size < sizeof small ? small : (char *)malloc(size + 1);
  memcpy(copy, text + 16, size);
  copy[size] = 0;
  double x = strtod(copy, nullptr);
  if (copy != small) free(copy);
  int64_t bits;
  memcpy(&bits, &x, sizeof bits);
  return bits;
}

// Full path to the running program's file; an empty string when it cannot be determined.
Ref host_program() {
  char found[PATH_MAX] = "";
  char full[PATH_MAX] = "";
#ifdef __APPLE__
  uint32_t size = sizeof found;
  if (_NSGetExecutablePath(found, &size) != 0) found[0] = 0;
#else
  ssize_t got = readlink("/proc/self/exe", found, sizeof found - 1);
  found[got > 0 ? got : 0] = 0;
#endif
  if (!found[0] || !realpath(found, full)) full[0] = 0;
  return bytesOf(full, strlen(full));
}

// --- keyboard (std/io.readKey) ---
//
// A terminal usually delivers input in whole lines. For the program to get a single key,
// the terminal is switched (no waiting for Enter, no echo) and restored at every
// end of the program.
static termios savedTerminal;
static bool keyboard = false;

// --- full-screen programs (std/term) ---
//
// Raw mode: every key arrives at once and unchanged (no echo, no line editing, Enter is
// byte 13, Ctrl-S and Ctrl-Q are keys); Ctrl-Z and Ctrl-\ still act, and Ctrl-C does
// unless the program asked for it as a key (interrupt 0). The program gives
// the bytes that set the screen up (enter) and put it back (leave); the runtime writes
// leave at every end of the program and around a suspension (Ctrl-Z), so the terminal
// is never left in the program's state. All of it works from a signal handler: only
// write and tcsetattr on data set up before.
static termios cookedTerminal, rawTerminal;
static volatile sig_atomic_t rawMode = 0;
static char screenEnter[256], screenLeave[256];
static size_t screenEnterSize = 0, screenLeaveSize = 0;
// Counts resumes after a suspension: the size the program reads changes, so it redraws.
static std::atomic<int64_t> resumes{0};

static void writeAll(const char *data, size_t size) {
  while (size > 0) {
    ssize_t sent = write(1, data, size);
    if (sent < 0 && errno == EINTR) continue;
    if (sent <= 0) return;
    data += sent;
    size -= (size_t)sent;
  }
}

static void leaveRaw() {
  if (!rawMode) return;
  rawMode = 0;
  writeAll(screenLeave, screenLeaveSize);
  tcsetattr(0, TCSANOW, &cookedTerminal);
}

static void restoreTerminal() {
  leaveRaw();
  if (keyboard) tcsetattr(0, TCSANOW, &savedTerminal);
  keyboard = false;
}

static void onStop(int sig) {
  restoreTerminal();
  signal(sig, SIG_DFL);
  raise(sig);
}

// Ctrl-Z: the shell gets its terminal back; the program stops here until it is resumed.
static void onSuspend(int) {
  if (!rawMode) {
    raise(SIGSTOP);
    return;
  }
  writeAll(screenLeave, screenLeaveSize);
  tcsetattr(0, TCSANOW, &cookedTerminal);
  raise(SIGSTOP);
  tcsetattr(0, TCSANOW, &rawTerminal);
  writeAll(screenEnter, screenEnterSize);
  resumes++;
}

int64_t host_terminal_size() {
  winsize size = {};
  if (ioctl(1, TIOCGWINSZ, &size) != 0 || size.ws_col == 0) return 0;
  return (resumes.load() << 32) | ((int64_t)size.ws_col << 16) | (int64_t)size.ws_row;
}

int64_t host_terminal_raw(Ref enter, int64_t interrupt, Ref leave) {
  static std::mutex once;
  std::lock_guard<std::mutex> lock(once);
  if (rawMode) return 1;
  if (!isatty(0) || !isatty(1) || tcgetpgrp(0) != getpgrp() || tcgetattr(0, &cookedTerminal) != 0) return 0;
  if (lengthOf(enter) > sizeof screenEnter || lengthOf(leave) > sizeof screenLeave) return 0;
  rawTerminal = cookedTerminal;
  rawTerminal.c_lflag &= ~(tcflag_t)(ICANON | ECHO | IEXTEN);
  rawTerminal.c_iflag &= ~(tcflag_t)(IXON | ICRNL | INLCR);
  rawTerminal.c_cc[VMIN] = 1;
  rawTerminal.c_cc[VTIME] = 0;
  // Only the interrupt character is switched off, so Ctrl-C arrives as byte 3 while
  // Ctrl-Z still suspends and Ctrl-\ still stops a program that no longer listens.
  if (!interrupt) rawTerminal.c_cc[VINTR] = _POSIX_VDISABLE;
  if (tcsetattr(0, TCSANOW, &rawTerminal) != 0) return 0;
  screenEnterSize = lengthOf(enter);
  screenLeaveSize = lengthOf(leave);
  memcpy(screenEnter, enter + 16, screenEnterSize);
  memcpy(screenLeave, leave + 16, screenLeaveSize);
  fflush(stdout);
  writeAll(screenEnter, screenEnterSize);
  rawMode = 1;
  static bool installed = false;
  if (!installed) {
    installed = true;
    atexit(restoreTerminal);
    signal(SIGINT, onStop);
    signal(SIGTERM, onStop);
    signal(SIGHUP, onStop);
    signal(SIGQUIT, onStop);
    signal(SIGTSTP, onSuspend);
  }
  return 1;
}

int64_t host_terminal_restore() {
  fflush(stdout);
  leaveRaw();
  return 1;
}

// 1: input is a foreground terminal and delivers single keys; 0: there is no keyboard.
int64_t host_keyboard() {
  static std::mutex once;
  std::lock_guard<std::mutex> lock(once);
  if (keyboard) return 1;
  if (!isatty(0) || tcgetpgrp(0) != getpgrp() || tcgetattr(0, &savedTerminal) != 0) return 0;
  termios mode = savedTerminal;
  mode.c_lflag &= ~(tcflag_t)(ICANON | ECHO);
  mode.c_cc[VMIN] = 1;
  mode.c_cc[VTIME] = 0;
  if (tcsetattr(0, TCSANOW, &mode) != 0) return 0;
  keyboard = true;
  atexit(restoreTerminal);
  signal(SIGINT, onStop);
  signal(SIGTERM, onStop);
  return 1;
}

// The reason for the last failed host operation; std reads it right after it (hostError).
Ref host_error();

// main returned Err: the message to standard error and exit with code 1.
void host_fail(Ref text) {
  restoreTerminal();
  fflush(stdout);
  fprintf(stderr, "error: %s\n", textOf(text).c_str());
  fflush(stderr);
  _exit(1);
}

// The functions below do not touch program memory, so they can run on a helper thread.
// They leave the reason for a failure in error.

// Description of the last system error; strerror is not thread-safe.
// Next to the text the error kind is kept (errorKind), by which the program tells cases apart:
// 0 other, 1 no such file or directory, 2 access denied, 3 nobody listens at the address,
// 4 address in use, 5 unknown host name, 6 nothing to read yet (host_receive),
// 7 timed out, and from TLS: 8 certificate not trusted, 9 certificate expired or not yet
// valid, 10 certificate for another host name, 11 handshake failed.
static thread_local int64_t errorKind = 0;

static std::string reason() {
  int code = errno;
  errorKind = code == ENOENT || code == ENOTDIR ? 1 : code == EACCES || code == EPERM ? 2 : code == ECONNREFUSED ? 3 : code == EADDRINUSE ? 4 : 0;
  char text[256] = "";
  strerror_r(code, text, sizeof text);
  return text;
}

static bool readFile(const std::string &path, std::string &all, std::string &error) {
  FILE *file = fopen(path.c_str(), "rb");
  if (!file) {
    error = reason();
    return false;
  }
  char chunk[1 << 16];
  size_t got;
  while ((got = fread(chunk, 1, sizeof chunk, file)) > 0) all.append(chunk, got);
  bool failed = ferror(file) != 0;
  if (failed) error = reason();
  fclose(file);
  return !failed;
}

// A program's bytes kept for a job on another thread. Megabytes lie in memory mapped for
// them and unmapped after (M621): as a block of malloc's they stayed counted as the
// process's once given back (a tool's compiled code written to the cache: 13 MB).
struct Blob {
  char *at;
  size_t size;
  bool mapped;
  explicit Blob(Ref from) : size(lengthOf(from)) {
    mapped = size >= (1u << 20);
    void *made = mapped ? mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0) : malloc(size ? size : 1);
    if (mapped && made == MAP_FAILED) {
      mapped = false;
      made = malloc(size);
    }
    at = (char *)made;
    memcpy(at, from + 16, size);
  }
  Blob(const Blob &) = delete;
  ~Blob() { if (mapped) munmap(at, size); else free(at); }
};

static bool writeFile(const std::string &path, const Blob &data, std::string &error) {
  FILE *file = fopen(path.c_str(), "wb");
  if (!file) {
    error = reason();
    return false;
  }
  bool ok = fwrite(data.at, 1, data.size, file) == data.size;
  if (!ok) error = reason();
  if (fclose(file) != 0 && ok) {
    error = reason();
    ok = false;
  }
  return ok;
}

// --- standard input (M120) ---
//
// Standard input is read without background threads. std asks for data with the
// synchronous functions below; when they would have to wait, it waits for descriptor 0
// in the task loop (hostReady, poll) and asks again. Bytes read but not yet taken stay
// in inputAhead, so io.read, readAll, readLine and readKey can be mixed without losing
// input.
static std::mutex inputLock;
static std::string inputAhead;
static bool inputEnded = false;  // the last host_input_line found the end of input

// One read from descriptor 0 into inputAhead when it has data now (poll without
// waiting). Result: 1 read something, 0 end of input or error, -1 nothing yet.
static int readAvailable() {
  pollfd one = {0, POLLIN, 0};
  int ready;
  do ready = poll(&one, 1, 0);
  while (ready < 0 && errno == EINTR);
  if (ready == 0) return -1;
  if (ready < 0) return 0;
  char chunk[1 << 16];
  ssize_t got;
  do got = read(0, chunk, sizeof chunk);
  while (got < 0 && errno == EINTR);
  if (got < 0) return errno == EAGAIN || errno == EWOULDBLOCK ? -1 : 0;
  if (got == 0) return 0;
  inputAhead.append(chunk, (size_t)got);
  return 1;
}

static std::string lossyUtf8(const char *text, size_t size);

// At most limit bytes of input: from inputAhead, or else from one read when descriptor
// 0 has data now. Empty bytes: input has ended. No object: nothing yet (std waits).
Ref host_input_some(int64_t limit) {
  std::lock_guard<std::mutex> hold(inputLock);
  if (inputAhead.empty()) {
    int got = readAvailable();
    if (got < 0) return 0;
    if (got == 0) return bytesOf("", 0);
  }
  size_t size = limit < 1 ? 0 : std::min((size_t)limit, inputAhead.size());
  Ref out = bytesOf(inputAhead.data(), size);
  inputAhead.erase(0, size);
  return out;
}

// The next line without "\n" or "\r\n", as valid UTF-8 (an invalid byte becomes U+FFFD),
// reading only what descriptor 0 has now. inputLock must be held. Result: 1 a line,
// 0 input has ended and nothing is left, -1 no whole line yet. The last line may lack "\n".
static int takeLine(std::string &line) {
  inputEnded = false;
  size_t from = 0;
  for (;;) {
    size_t at = inputAhead.find('\n', from);
    if (at != std::string::npos) {
      line = inputAhead.substr(0, at);
      inputAhead.erase(0, at + 1);
      break;
    }
    from = inputAhead.size();
    int got = readAvailable();
    if (got < 0) return -1;
    if (got == 0) {
      inputEnded = true;
      if (inputAhead.empty()) return 0;
      line.swap(inputAhead);
      inputAhead.clear();
      break;
    }
  }
  if (!line.empty() && line.back() == '\r') line.pop_back();
  line = lossyUtf8(line.data(), line.size());
  return 1;
}

// The next line, reading only what descriptor 0 has now (takeLine). No object: there is
// no whole line yet, or input has ended (host_input_ended tells which).
Ref host_input_line() {
  std::lock_guard<std::mutex> hold(inputLock);
  std::string line;
  if (takeLine(line) != 1) return 0;
  return bytesOf(line.data(), line.size());
}

// Whether the last host_input_line found the end of input.
int64_t host_input_ended() {
  std::lock_guard<std::mutex> hold(inputLock);
  return inputEnded ? 1 : 0;
}

static std::vector<std::string> textsOf(Ref array) {
  std::vector<std::string> texts;
  for (uint32_t k = 0; k < lengthOf(array); k++) texts.push_back(textOf(refAt(array, 16 + k * 8)));
  return texts;
}

// Ends the program immediately, without defer blocks.
void host_exit(int64_t code) {
  reportCopies();
  restoreTerminal();
  fflush(stdout);
  _exit((int)code);
}

// --- standard output (std/io) ---

// Bytes to standard output, without a line end; 1 on success.
int32_t host_output(Ref data) {
  size_t size = lengthOf(data);
  return fwrite(data + 16, 1, size, stdout) == size ? 1 : 0;
}

// Bytes to standard error (M116). First what is waiting in the standard output
// buffer goes out, to keep the order in the terminal.
int32_t host_output_error(Ref data) {
  fflush(stdout);
  size_t size = lengthOf(data);
  bool ok = fwrite(data + 16, 1, size, stderr) == size;
  fflush(stderr);
  return ok ? 1 : 0;
}

// --- TCP sockets (std/net) ---

// A write to a connection closed by the other side must be an error, not the end of
// the program. SIGPIPE stays enabled for the whole process (M116): a closed pipe on
// standard output ends the program quietly, as in C (`program | head`). So
// a socket disables it only for itself: on macOS with a socket option, on Linux with the
// MSG_NOSIGNAL flag on send.
// A connected socket does not block: reads, writes and closing never stop the thread, and
// std/net waits for readiness in the task loop. (send with MSG_DONTWAIT alone could still
// block on macOS: a test with one thread that echoes to itself hung in send.)
static void nonBlocking(int fd) { fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK); }

static void noSigpipe(int fd) {
#ifdef SO_NOSIGPIPE
  int yes = 1;
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof yes);
#else
  (void)fd;
#endif
}

#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

// --- processes (M121) ---

// The program's path: a name with "/" as given, otherwise the first executable file
// in a PATH directory. Relative PATH entries (".", empty) are skipped, as in Go since
// 1.19: a program from the current directory must not start in place of a system one.
static bool findProgram(const std::string &name, std::string &found) {
  if (name.find('/') != std::string::npos) {
    found = name;
    return true;
  }
  const char *path = getenv("PATH");
  std::string list = path ? path : "/usr/bin:/bin";
  size_t start = 0;
  for (;;) {
    size_t end = list.find(':', start);
    std::string dir = list.substr(start, end == std::string::npos ? std::string::npos : end - start);
    if (!dir.empty() && dir[0] == '/') {
      std::string full = dir + "/" + name;
      struct stat info;
      if (stat(full.c_str(), &info) == 0 && S_ISREG(info.st_mode) && access(full.c_str(), X_OK) == 0) {
        found = full;
        return true;
      }
    }
    if (end == std::string::npos) return false;
    start = end + 1;
  }
}

static void closeOnExec(int fd) { fcntl(fd, F_SETFD, FD_CLOEXEC); }

// Runs a program and waits for it to end. mode: 1 collects standard output and error,
// 2 writes input to its standard input, 4 gives it empty standard input; otherwise it
// inherits them. env: "NAME=value" entries set on top of the program's environment;
// dir: working directory ("" = the same). Result in out: 4 bytes of the status (exit
// code, or 256 + signal number), 4 bytes of the output size, the output, the error
// output (sizes little-endian). Output and error are read and input written at the
// same time (poll), so a program that fills one pipe never waits for us forever.
// Milliseconds of a steady clock: for time limits.
static int64_t steadyMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

// Whether a tool, or a program run for one (M596), gets this variable of the app's (M594): keys and tokens of other programs
// are there too, and a tool cannot read its environment anyway (std/env is closed to it).
static bool forTool(const std::string &name) {
  static const char *const plain[] = {"PATH", "HOME", "TMPDIR", "TZ", "LANG", "__CF_USER_TEXT_ENCODING"};
  for (const char *one : plain)
    if (name == one) return true;
  return name.rfind("LC_", 0) == 0 || name.rfind("LANG_", 0) == 0 || name.rfind("JIT_", 0) == 0;
}

// This program's environment with the given "NAME=value" entries set on top.
static std::vector<std::string> environmentWith(const std::vector<std::string> &env, bool tool = false) {
  std::vector<std::string> vars;
  for (char **one = environ; *one; one++) {
    std::string entry = *one;
    std::string name = entry.substr(0, entry.find('='));
    bool replaced = false;
    for (auto &given : env) replaced = replaced || given.substr(0, given.find('=')) == name;
    if (!replaced && (!tool || forTool(name))) vars.push_back(entry);
  }
  for (auto &given : env) vars.push_back(given);
  return vars;
}

// mode: bit 0 collect the output, bit 1 write the input, bit 2 empty input; above
// bit 8 a time limit in milliseconds (0: none, M457). When the time runs out, the
// program and what it started are killed (it runs in a process group of its own) and
// the code is 512.
static bool runProcess(const std::vector<std::string> &command, const std::vector<std::string> &env,
                       const std::string &dir, const std::string &input, int64_t mode,
                       std::string &out, std::string &error) {
  int64_t limit = mode >> 8;
  mode &= 255;
  int64_t deadline = limit > 0 ? steadyMs() + limit : 0;
  bool timedOut = false;
  if (command.empty()) {
    error = "empty command";
    errorKind = 0;
    return false;
  }
  std::string program;
  if (!findProgram(command[0], program)) {
    error = "program not found";
    errorKind = 1;
    return false;
  }
  std::vector<std::string> vars = environmentWith(env);
  std::vector<char *> argv, envp;
  for (auto &one : command) argv.push_back((char *)one.c_str());
  argv.push_back(nullptr);
  for (auto &one : vars) envp.push_back((char *)one.c_str());
  envp.push_back(nullptr);

  bool capture = (mode & 1) != 0, feed = (mode & 2) != 0, empty = (mode & 4) != 0;
  int outPipe[2] = {-1, -1}, errPipe[2] = {-1, -1}, inPair[2] = {-1, -1};
  // Input goes through a socket pair, not a pipe: a program that ends without reading
  // it must not end ours with SIGPIPE (M116 keeps SIGPIPE enabled).
  bool opened = (!capture || (pipe(outPipe) == 0 && pipe(errPipe) == 0)) &&
                (!feed || socketpair(AF_UNIX, SOCK_STREAM, 0, inPair) == 0);
  if (!opened) {
    error = reason();
    for (int fd : {outPipe[0], outPipe[1], errPipe[0], errPipe[1], inPair[0], inPair[1]})
      if (fd >= 0) close(fd);
    return false;
  }
  for (int fd : {outPipe[0], outPipe[1], errPipe[0], errPipe[1], inPair[0], inPair[1]})
    if (fd >= 0) closeOnExec(fd);
  if (feed) noSigpipe(inPair[0]);

  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  if (capture) {
    posix_spawn_file_actions_adddup2(&actions, outPipe[1], 1);
    posix_spawn_file_actions_adddup2(&actions, errPipe[1], 2);
  }
  if (feed) posix_spawn_file_actions_adddup2(&actions, inPair[1], 0);
  else if (empty) posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0);
  // The _np name works on macOS and on Linux (glibc 2.29+); macOS 26 marks it deprecated
  // in favour of the POSIX 2024 name, which older systems lack.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  if (!dir.empty()) posix_spawn_file_actions_addchdir_np(&actions, dir.c_str());
#pragma clang diagnostic pop
  // With a time limit the program gets a process group of its own, so that killing it
  // also ends what it started (which might hold its output open).
  posix_spawnattr_t attributes;
  posix_spawnattr_init(&attributes);
  if (limit > 0) {
    posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETPGROUP);
    posix_spawnattr_setpgroup(&attributes, 0);
  }
  pid_t child;
  int failed = posix_spawn(&child, program.c_str(), &actions, &attributes, argv.data(), envp.data());
  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attributes);
  for (int fd : {outPipe[1], errPipe[1], inPair[1]})
    if (fd >= 0) close(fd);
  if (failed != 0) {
    errno = failed;
    error = reason();
    for (int fd : {outPipe[0], errPipe[0], inPair[0]})
      if (fd >= 0) close(fd);
    return false;
  }

  std::string output, errors;
  size_t sent = 0;
  int inFd = feed ? inPair[0] : -1;
  if (inFd >= 0 && input.empty()) {
    close(inFd);
    inFd = -1;
  }
  if (inFd >= 0) fcntl(inFd, F_SETFL, fcntl(inFd, F_GETFL) | O_NONBLOCK);
  int outFd = capture ? outPipe[0] : -1, errFd = capture ? errPipe[0] : -1;
  while (outFd >= 0 || errFd >= 0 || inFd >= 0) {
    pollfd watched[3];
    int count = 0;
    if (outFd >= 0) watched[count++] = {outFd, POLLIN, 0};
    if (errFd >= 0) watched[count++] = {errFd, POLLIN, 0};
    if (inFd >= 0) watched[count++] = {inFd, POLLOUT, 0};
    int wait = -1;
    if (limit > 0) {
      int64_t left = deadline - steadyMs();
      if (left <= 0) {
        kill(-child, SIGKILL);
        timedOut = true;
        for (int fd : {outFd, errFd, inFd})
          if (fd >= 0) close(fd);
        break;
      }
      wait = (int)std::min<int64_t>(left, 1 << 30);
    }
    if (poll(watched, (nfds_t)count, wait) < 0) {
      if (errno == EINTR) continue;
      break;
    }
    for (int k = 0; k < count; k++) {
      if (watched[k].revents == 0) continue;
      int fd = watched[k].fd;
      if (fd == inFd) {
        ssize_t put = send(fd, input.data() + sent, input.size() - sent, MSG_NOSIGNAL);
        if (put > 0) sent += (size_t)put;
        if (sent == input.size() || (put < 0 && errno != EAGAIN && errno != EINTR)) {
          close(inFd);
          inFd = -1;
        }
      } else {
        char chunk[1 << 16];
        ssize_t got = read(fd, chunk, sizeof chunk);
        if (got > 0) (fd == outFd ? output : errors).append(chunk, (size_t)got);
        else if (got == 0 || errno != EINTR) {
          close(fd);
          (fd == outFd ? outFd : errFd) = -1;
        }
      }
    }
  }
  int status = 0;
  // Its outputs closed (or not collected): with a time limit, wait no longer than it.
  while (limit > 0 && !timedOut) {
    pid_t done = waitpid(child, &status, WNOHANG);
    if (done == child) break;
    if (done < 0 && errno != EINTR) break;
    if (steadyMs() >= deadline) {
      kill(-child, SIGKILL);
      timedOut = true;
      break;
    }
    usleep(5000);
  }
  if (limit <= 0 || timedOut) {
    while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
  }
  uint32_t code = timedOut ? 512 : WIFSIGNALED(status) ? 256 + (uint32_t)WTERMSIG(status) : (uint32_t)WEXITSTATUS(status);
  uint32_t size = (uint32_t)output.size();
  out.clear();
  for (int k = 0; k < 4; k++) out.push_back((char)((code >> (8 * k)) & 255));
  for (int k = 0; k < 4; k++) out.push_back((char)((size >> (8 * k)) & 255));
  out += output;
  out += errors;
  return true;
}

// An address of this computer or of the network it is in, which nobody outside can reach.
static bool isPrivate(const sockaddr *address) {
  uint32_t v4 = 0;
  if (address->sa_family == AF_INET6) {
    const uint8_t *b = ((const sockaddr_in6 *)address)->sin6_addr.s6_addr;
    static const uint8_t mapped[12] = {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff};
    static const uint8_t none[15] = {0};
    if (memcmp(b, none, 15) == 0 && b[15] <= 1) return true;
    if (memcmp(b, mapped, 12) != 0) return (b[0] & 0xfe) == 0xfc || (b[0] == 0xfe && (b[1] & 0xc0) == 0x80);
    v4 = (uint32_t)b[12] << 24 | (uint32_t)b[13] << 16 | (uint32_t)b[14] << 8 | b[15];
  } else if (address->sa_family == AF_INET) {
    v4 = ntohl(((const sockaddr_in *)address)->sin_addr.s_addr);
  } else {
    return true;
  }
  uint32_t first = v4 >> 24;
  return first == 0 || first == 10 || first == 127 || (v4 >> 16) == 0xc0a8 || (v4 >> 16) == 0xa9fe || (v4 >> 20) == 0xac1 || (v4 >> 22) == (100u << 2 | 1);
}

// A port with this added: only an address that is not private will do (std/toolhost, M595).
static const int64_t onlyPublic = 1 << 20;

// A listening socket (listening) or one connected to the address; -1 on failure.
static int64_t openSocket(const std::string &host, int64_t port, bool listening, std::string &error) {
  addrinfo hints = {};
  hints.ai_socktype = SOCK_STREAM;
  if (listening) hints.ai_flags = AI_PASSIVE;
  addrinfo *found = nullptr;
  bool outside = !listening && port >= onlyPublic;
  if (outside) port -= onlyPublic;
  int lookup = getaddrinfo(host.c_str(), std::to_string(port).c_str(), &hints, &found);
  if (lookup != 0) {
    error = gai_strerror(lookup);
    errorKind = 5;
    return -1;
  }
  int fd = -1;
  for (addrinfo *one = found; one && fd < 0; one = one->ai_next) {
    if (outside && isPrivate(one->ai_addr)) {
      error = "the name leads to an address inside your own network";
      errorKind = 0;
      continue;
    }
    fd = socket(one->ai_family, one->ai_socktype, one->ai_protocol);
    if (fd < 0) {
      error = reason();
      continue;
    }
    int yes = 1;
    noSigpipe(fd);
    if (listening) setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);
    bool ok = listening ? bind(fd, one->ai_addr, one->ai_addrlen) == 0 && listen(fd, 64) == 0 : connect(fd, one->ai_addr, one->ai_addrlen) == 0;
    if (!ok) {
      error = reason();
      close(fd);
      fd = -1;
    } else if (!listening) {
      nonBlocking(fd);
    }
  }
  freeaddrinfo(found);
  return fd;
}

int64_t host_listen(Ref host, int64_t port);

// The port the socket actually listens on (after listen with port 0 the system picks it).
int64_t host_port(int64_t fd) {
  sockaddr_storage address = {};
  socklen_t length = sizeof address;
  if (getsockname((int)fd, (sockaddr *)&address, &length) != 0) return -1;
  if (address.ss_family == AF_INET6) return ntohs(((sockaddr_in6 *)&address)->sin6_port);
  return ntohs(((sockaddr_in *)&address)->sin_port);
}

// A task woken by closing the socket (host_close) may no longer read from it,
// write to it or accept on it: the socket number may have got a new connection
// meanwhile. The first operation of such a task ends as on a closed socket.
static bool staleSocket(int64_t fd);

// Waits for a connection. What the program printed goes out first: otherwise
// a server message would wait in the buffer until someone connects.
int64_t host_accept(int64_t fd) {
  fflush(stdout);
  // The accepting task was woken by closing the listener (M460): the socket number may
  // belong to a new connection by now.
  if (staleSocket(fd)) return -1;
  for (;;) {
    int got = accept((int)fd, nullptr, nullptr);
    if (got >= 0) {
      noSigpipe(got);
      nonBlocking(got);
    }
    if (got >= 0 || errno != EINTR) return got;
  }
}

// Does not wait: when the socket has nothing yet, the result is empty and the error kind
// is 6, and std/net waits for the socket in the task loop and asks again. Trying first
// saves a wait when data is already there (a check with poll costs as much as a read).
static void noteKind(int64_t kind);

// Returns at most limit bytes that have arrived; nothing when the other side finished or on error.
Ref host_receive(int64_t fd, int64_t limit) {
  noteKind(0);
  if (staleSocket(fd)) return bytesOf("", 0);
  char chunk[1 << 16];  // on the stack: each thread has its own
  size_t want = limit < 1 ? 0 : (size_t)limit < sizeof chunk ? (size_t)limit : sizeof chunk;
  ssize_t got;
  do got = want == 0 ? 0 : recv((int)fd, chunk, want, MSG_DONTWAIT);
  while (got < 0 && errno == EINTR);
  if (got < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) noteKind(6);
  return bytesOf(chunk, got > 0 ? (size_t)got : 0);
}

// Sends as many bytes from position from as the socket accepts without waiting.
// Result: the number of bytes sent (0: nothing fits now), -1 on error.
int64_t host_send(int64_t fd, Ref data, int64_t from) {
  if (staleSocket(fd)) return -1;
  size_t size = lengthOf(data);
  if (from < 0 || (size_t)from >= size) return 0;
  for (;;) {
    ssize_t sent = send((int)fd, data + 16 + from, size - (size_t)from, MSG_DONTWAIT | MSG_NOSIGNAL);
    if (sent >= 0) return sent;
    if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
    if (errno != EINTR) return -1;
  }
}

// --- waiting: sockets, background jobs and messages between threads ---
//
// The program does not wait in a system call. An operation returns a future, and the task
// queue, when there is nothing to do, calls host_poll: it waits for the first ready
// socket, finished job or message from another thread.

// Waiting for a socket ready for reading or writing. The registry holds its own
// reference to the future.
// Timer: a future to complete when the clock reaches deadline.
struct Timer {
  int64_t deadline;
  Ref future;
};

struct Waiting {
  int fd;
  bool writing;
  Ref future;
};

// Sockets whose waiting does not keep a finished program running (host_grant_start op
// 11): a tool's panel listens to the app as long as the tool's own code runs, no longer.
static std::atomic<bool> background[65536];

static bool inBackground(int fd) { return fd >= 0 && fd < 65536 && background[fd].load(std::memory_order_relaxed); }

// Background job: what the system does not allow waiting for with poll (a file, another program,
// establishing a connection) is done by a helper thread. The thread does not touch program memory:
// it gets copies of the arguments and leaves the result here; the program collects it after await.
struct Job {
  std::string bytes;
  // Bytes by the megabyte (a font read whole, a tool's frame) lie in memory of their own,
  // mapped and unmapped, and not in `bytes` (M619): a block of that size given back to
  // malloc stays counted as the process's, and one that grew by appending leaves several.
  char *region = nullptr;
  size_t room = 0, held = 0;
  Ref ready = 0;                // the bytes as an object that is there already (a mapped file)
  ~Job() { if (region) munmap(region, room); }
  std::string error;            // the reason on failure
  int64_t kind = 0;             // error kind (errorKind)
  bool hasBytes = false;
  int64_t number = 0;
  Ref future = 0;           // who waits for the end
  bool finished = false;        // the end already collected from the pipe
};

// Worker threads (M64). Each actor lives on one thread: its state lies there and its
// methods run there. Each thread has its own task queue (in the program)
// and its own objects; an object is never shared by two threads, so reference
// counts stay plain. Values passing between threads are copied:
// the sender holds its value until the receiver confirms it has a copy,
// and the receiver reads it directly from the sender's memory (values are constant).
enum Kind {
  Call,     // a message to an actor: root is its environment (code, future, actor, arguments)
  Adopt,    // a new actor: root is the cell with the initial state
  Ack,      // copy ready: the sender may release root; future is the list of blocks given back for moved ones
  Reply,    // a message result: root is the completed future at the receiver, future is the sender's future
  Done,     // result collected: the receiver may release root; future as for Ack
  Retain,   // another thread holds a handle to actor number id (root: its cell, when known)
  Release,  // a thread released a handle to actor number id
  Await,    // root is the future of this message's receiver; its result must go to future at the sender
  Nudge     // just a wake-up
};

struct Message {
  Kind kind;
  int from;
  Ref root;
  Ref future;
  int32_t id;
};

struct Exported {
  Ref cell = 0;             // the actor's cell; the registry holds a reference to it
  int count = 0;                // how many threads hold a handle
};

struct Origin {
  int worker;
  Ref future;
};

struct Worker {
  int index = 0;
  std::vector<Waiting> waiting;
  std::vector<Timer> timers;
  std::unordered_map<int, int> stale;   // socket -> how many tasks its closing woke
  std::map<int64_t, Job *> jobs;
  int unfinished = 0;           // jobs whose end has not been collected yet
  int pipe[2] = {-1, -1};       // wakes poll: the number of a finished job or 0 (there are messages)
  std::deque<Ref> resolved;   // futures for host_poll to complete, in arrival order
  std::deque<Waiting> woken;    // tasks of ready sockets, to wake after resolved (host_close sees them)
  size_t turn = 0;              // how many of woken this round may still wake before the next poll
  std::string lastError;        // the reason for the last failed host operation
  int64_t lastKind = 0;         // and its kind (errorKind)
  bool more = false;            // host_poll added tasks to the program's queue
  std::unordered_map<int32_t, Exported> exported;  // my actors known to other threads, by number
  std::unordered_map<uint64_t, Ref> proxies;   // handles to other threads' actors: (thread, number) -> cell
  std::unordered_map<Ref, std::vector<Origin>> replies;  // my future -> who on other threads waits for its result
  // The fields below are protected by the thread's own box lock (before, one lock for all
  // threads: with many threads sending, they waited for each other).
  std::mutex box;
  std::deque<Message> inbox;
  bool quiet = false;           // the thread waits and will do nothing more on its own
  bool nudged = false;          // a wake-up is already in the pipe
  bool sleeping = false;        // the thread waits in poll: only then a message must wake it
};

static std::mutex gate;
// The threads: [0] is the main thread, then the shared ones (LANG_THREADS or one per core,
// counting the main thread), then those of pools (M448). A pool adds its threads while
// others read the list, so it does not move: a fixed array and a count that only grows.
struct Threads {
  static const size_t capacity = 256;
  Worker *at[capacity] = {};
  std::atomic<size_t> count{0};
  size_t size() const { return count.load(); }
  Worker *operator[](size_t index) const { return at[index]; }
  Worker *const *begin() const { return at; }
  Worker *const *end() const { return at + count.load(); }
  void add(Worker *one) { at[count.load()] = one; count++; }
};
static Threads workers;
static size_t shared = 1;               // the main thread and the shared ones: workers[0, shared)

// A pool: its threads, workers[first, first + count), and whose turn the next actor is.
struct ThreadPool {
  size_t first = 0;
  size_t count = 0;
  std::atomic<uint32_t> next{0};
};
static ThreadPool threadPools[Threads::capacity];
static std::atomic<size_t> poolCount{1};   // pool 0 means none: the shared threads
static std::mutex poolLock;
static std::atomic<bool> started{false};  // worker threads are running
static int quietCount = 0;              // under the gate lock: the threads that are quiet
static bool finished = false;           // under the gate lock: all threads wait, the program is ending
static std::atomic<int32_t> nextActor{1};
static std::atomic<uint32_t> nextPlace{1};
static std::atomic<int64_t> nextJob{1};

// From the program: type shapes (described in the compiler, emit.yolo) and task queue functions.
static const int32_t *shapes = nullptr;
static const int32_t *shapeAt = nullptr;
static int32_t (*taskFail)() = nullptr;
static int32_t (*taskRootDead)() = nullptr;
static int32_t (*taskDrain)() = nullptr;
static int32_t (*taskEnqueue)(Ref) = nullptr;
static int32_t (*taskAttach)(Ref) = nullptr;

static inline Worker &self() { return *thread()->worker; }

static const int32_t *shapeOf(Ref ref) { return shapes + shapeAt[word(ref, 4)]; }

[[noreturn]] static void fatal(const char *text) {
  fflush(stdout);
  printf("panic: %s\n", text);
  fflush(stdout);
  fprintf(stderr, "panic: %s\n", text);
  _exit(1);
}

static void nudge(Worker &w) {
  int64_t zero = 0;
  while (write(w.pipe[1], &zero, sizeof zero) < 0 && errno == EINTR) {}
}

// The read end does not block: host_poll reads it until it is empty.
static void ensurePipe(Worker &w) {
  if (w.pipe[0] >= 0) return;
  if (pipe(w.pipe) != 0) fatal("failed to create the thread pipe");
  fcntl(w.pipe[0], F_SETFL, fcntl(w.pipe[0], F_GETFL) | O_NONBLOCK);
}

static void post(int to, Message message) {
  Worker &w = *workers[(size_t)to];
  bool wake;
  {
    std::lock_guard<std::mutex> lock(w.box);
    w.inbox.push_back(message);
    // The quiet flag and the count change together (gate inside box, the only order
    // of the two locks), so the count never includes a thread that is not quiet.
    if (w.quiet) {
      std::lock_guard<std::mutex> count(gate);
      w.quiet = false;
      quietCount--;
    }
    // A thread that is not in poll will see the inbox on its next pass by itself; only
    // a sleeping one needs the pipe (a write, and the kernel waking the thread).
    wake = w.sleeping && !w.nudged;
    if (wake) w.nudged = true;
  }
  if (wake) nudge(w);
}

// Objects shared by all threads: program constants and module constant values.
// Nobody frees them, so they need not be copied.
// The receiver cannot tell this from the count: the count of another thread's object is being changed
// by that thread. Constants from the program text lie outside the heap, and module constant values
// are created at program start, before the first worker thread: their set is
// only read afterwards.
static std::unordered_set<Ref> fixedObjects;
static Ref startEnd = nullptr;  // end of the heap after program start
static bool immortal(Ref ref) {
  return constant(ref) || (ref < startEnd && fixedObjects.count(ref) != 0);
}

// A new object of the same type as the model, with zeroed fields.
static Ref blank(Ref like) {
  uint32_t size = (uint32_t)shapeOf(like)[1];
  Ref out = allocate(size);
  memset(out + 8, 0, size - 8);
  word(out, 0) = 1;
  word(out, 4) = word(like, 4);
  return out;
}

// Copies into the current thread's memory a value from the memory of thread from. The result has its own
// reference. The same object met a second time gives the same copy.
//
// Move instead of copy (M65): a large array without references inside (bytes, string,
// array of numbers) that the sender no longer holds passes to the receiver as the same
// block. "The sender does not hold it" means: count 1 on it and on everything on the way from
// the message (owned). The sender's code has no way to reach such an object anymore, so the count
// will not grow and reading 1 is final; reading a larger number that is just
// decreasing only gives a plain copy. Zero is left in the sender's field: it frees the rest without it.
//
// The receiver will eventually free the moved array's block onto its own free list, while
// the sender would keep taking new ones from the heap. So for each moved block the receiver
// gives the sender a free block of the same size, if it has one (returned: a list
// linked by the first word, size in the second); it goes back with the copy confirmation.
static const uint32_t movedFrom = 512;  // larger blocks are moved, smaller ones are cheaper to copy

struct Copier {
  Worker &me;
  int from;
  std::unordered_map<Ref, Ref> seen;
  Ref returned = 0;

  // The value of field at of object parent from the sender's memory.
  Ref field(Ref parent, uint64_t at, bool owned) {
    Ref ref = refAt(parent, at);
    if (ref == 0 || immortal(ref)) return ref;
    // Shared by threads (M246): the same object, one holder more.
    if (countOf(ref) & sharedCount) {
      retain(ref);
      return ref;
    }
    if (!owned || countOf(ref) != 1) return copy(ref, false);
    const int32_t *shape = shapeOf(ref);
    if (shape[0] != 2 || shape[2]) return copy(ref, true);
    uint64_t block = rounded((uint64_t)(uint32_t)word(ref, 8) * (uint32_t)shape[1] + 16);
    if (block <= movedFrom) return copy(ref, true);
    refAt(parent, at) = nullptr;
    // Large blocks are shared by threads: there is nothing to give back.
    if (block < bigBlock) {
      Ref &list = listOf(block);
      if (list) {
        Ref spare = list;
        list = refAt(spare, 0);
        refAt(spare, 0) = returned;
        *(uint64_t *)(spare + 8) = block;
        returned = spare;
      }
    }
    return ref;
  }

  Ref structure(Ref ref, const int32_t *shape, bool owned) {
    uint32_t size = (uint32_t)shape[1];
    Ref out = allocate(size);
    memcpy(out + 8, ref + 8, size - 8);
    word(out, 0) = 1;
    word(out, 4) = word(ref, 4);
    seen[ref] = out;
    for (int32_t k = 0; k < shape[2]; k++) {
      uint32_t at = (uint32_t)shape[3 + k];
      refAt(out, at) = field(ref, at, owned);
    }
    return out;
  }

  // Actor: on the thread where it lives, the cell itself; elsewhere a handle (a cell
  // without state, with the thread and actor number), one per thread.
  Ref cell(Ref ref, const int32_t *shape) {
    uint32_t homeAt = (uint32_t)shape[3 + shape[2]];
    uint32_t idAt = (uint32_t)shape[4 + shape[2]];
    int32_t home = word(ref, homeAt);
    int32_t id = word(ref, idAt);
    if (id == 0) fatal("runtime: actor without a number in a message between threads");
    int owner = home ? home - 1 : from;
    if (owner == me.index) {
      auto found = me.exported.find(id);
      if (found == me.exported.end()) fatal("runtime: unknown actor in a message");
      retain(found->second.cell);
      return found->second.cell;
    }
    uint64_t key = ((uint64_t)(uint32_t)owner << 32) | (uint32_t)id;
    auto known = me.proxies.find(key);
    if (known != me.proxies.end()) {
      retain(known->second);
      return known->second;
    }
    uint32_t size = (uint32_t)shape[1];
    Ref out = allocate(size);
    memset(out + 8, 0, size - 8);
    word(out, 0) = 1;
    word(out, 4) = word(ref, 4);
    word(out, homeAt) = owner + 1;
    word(out, idAt) = id;
    me.proxies[key] = out;
    // The owner learns about the new handle before the sender releases its own.
    post(owner, {Retain, me.index, home ? 0 : ref, 0, id});
    return out;
  }

  Ref copy(Ref ref, bool owned) {
    auto known = seen.find(ref);
    if (known != seen.end()) {
      retain(known->second);
      return known->second;
    }
    const int32_t *shape = shapeOf(ref);
    switch (shape[0]) {
      case 2: {
        int32_t count = word(ref, 8);
        Ref out = lang_array(count, shape[1], word(ref, 4));
        word(out, 12) = word(ref, 12);
        seen[ref] = out;
        // Numbers directly; every reference in an element goes through a copy.
        memcpy(out + 16, ref + 16, (uint64_t)(uint32_t)count * (uint32_t)shape[1]);
        for (int32_t k = 0; k < count; k++) {
          for (int32_t r = 0; r < shape[2]; r++) {
            uint64_t at = 16 + (uint64_t)(uint32_t)k * (uint32_t)shape[1] + (uint32_t)shape[3 + r];
            refAt(out, at) = field(ref, at, owned);
          }
        }
        return out;
      }
      case 3:
        return cell(ref, shape);
      case 4: {
        // The future changes at the sender, so it is not read from here: an empty
        // counterpart is created, and the sender will send the result when it has it. The second
        // reference belongs to that reply.
        Ref out = blank(ref);
        seen[ref] = out;
        retain(out);
        post(from, {Await, me.index, ref, out, 0});
        return out;
      }
      case 1:
        return structure(ref, shape, owned);
      default:
        fatal("runtime: value without a shape in a message between threads");
    }
  }
};

// The compiler knows the layout of the message environment and of the future (lower.yolo): the environment
// is (code, future, actor cell, arguments), the future is (state, waiters, failure text, value).
static const uint32_t envFuture = 16, envCell = 24, futureState = 8, futureReason = 24, futureValue = 32;
static void shareFields(Ref object, uint32_t from, uint32_t skipA = 0, uint32_t skipB = 0);


static void receive(Worker &me, const Message &m) {
  switch (m.kind) {
    case Call: {
      const int32_t *shape = shapeOf(m.root);
      uint32_t size = (uint32_t)shape[1];
      Copier copier{me, m.from, {}};
      Ref env = allocate(size);
      memcpy(env + 8, m.root + 8, size - 8);
      word(env, 0) = 1;
      word(env, 4) = word(m.root, 4);
      Ref future = blank(refAt(m.root, envFuture));
      for (int32_t k = 0; k < shape[2]; k++) {
        uint32_t at = (uint32_t)shape[3 + k];
        if (at == envFuture) refAt(env, at) = future;
        else refAt(env, at) = copier.field(m.root, at, true);
      }
      me.replies[future].push_back({m.from, m.future});
      taskAttach(future);
      taskEnqueue(env);
      lang_release(env);
      me.more = true;
      post(m.from, {Ack, me.index, m.root, copier.returned, 0});
      break;
    }
    case Adopt: {
      const int32_t *shape = shapeOf(m.root);
      uint32_t size = (uint32_t)shape[1];
      Copier copier{me, m.from, {}};
      Ref cell = allocate(size);
      memcpy(cell + 8, m.root + 8, size - 8);
      word(cell, 0) = 1;
      word(cell, 4) = word(m.root, 4);
      for (int32_t k = 0; k < shape[2]; k++) {
        uint32_t at = (uint32_t)shape[3 + k];
        refAt(cell, at) = copier.field(m.root, at, true);
      }
      me.exported[m.id] = {cell, 1};
      post(m.from, {Ack, me.index, m.root, copier.returned, 0});
      break;
    }
    case Ack:
    case Done:
      // Free blocks from the receiver for arrays that passed to it without a copy.
      for (Ref at = m.future; at != nullptr;) {
        Ref next = refAt(at, 0);
        lang_dealloc(at, (int64_t)*(uint64_t *)(at + 8));
        at = next;
      }
      lang_release(m.root);
      break;
    case Reply: {
      const int32_t *shape = shapeOf(m.future);
      Ref returned = 0;
      if (word(m.root, futureState) == 1) {
        // The result's numbers directly; every reference in it goes through a copy.
        // Only this message still holds the sender's future: the result can be moved.
        memcpy(m.future + futureValue, m.root + futureValue, (uint32_t)shape[1] - futureValue);
        Copier copier{me, m.from, {}};
        for (int32_t k = 0; k < shape[2]; k++) {
          uint32_t at = (uint32_t)shape[3 + k];
          if (at >= futureValue) refAt(m.future, at) = copier.field(m.root, at, countOf(m.root) == 1);
        }
        returned = copier.returned;
      } else {
        // A failure or "never" (state 2 or 3, M110) on the other side: it passes to
        // the waiters here the same way, a failure with its text (M325).
        word(m.future, futureState) = word(m.root, futureState);
        Ref why = refAt(m.root, futureReason);
        if (why) refAt(m.future, futureReason) = bytesOf((const char *)(why + 16), lengthOf(why));
      }
      me.resolved.push_back(m.future);
      post(m.from, {Done, me.index, m.root, returned, 0});
      break;
    }
    case Retain: {
      Exported &one = me.exported[m.id];
      if (one.cell == 0) {
        if (m.root == 0) fatal("runtime: handle to an unknown actor");
        one.cell = m.root;
        retain(m.root);
      }
      one.count++;
      break;
    }
    case Release: {
      auto found = me.exported.find(m.id);
      if (found != me.exported.end() && --found->second.count == 0) {
        Ref cell = found->second.cell;
        me.exported.erase(found);
        lang_release(cell);
      }
      break;
    }
    case Await:
      // The sender of the message with this future holds it until the copy confirmation,
      // which arrives after this message.
      if (word(m.root, futureState) != 0) {
        retain(m.root);
        post(m.from, {Reply, me.index, m.root, m.future, 0});
      } else {
        auto &waiting = me.replies[m.root];
        if (waiting.empty()) taskAttach(m.root);
        waiting.push_back({m.from, m.future});
      }
      break;
    case Nudge:
      break;
  }
}

static void *work(void *raw);
static bool startThread(pthread_t *thread, void *(*body)(void *), void *arg);

// Starts the worker threads at the first actor that is to go to another thread.
static void startWorkers() {
  if (started) return;
  for (Worker *one : workers) ensurePipe(*one);
  started = true;
  for (size_t at = 1; at < workers.size(); at++) {
    pthread_t made;
    if (!startThread(&made, work, workers[at])) fatal("failed to start a worker thread");
    pthread_detach(made);
  }
}

// spawn: picks the actor's thread, in turn. Returns the cell when the actor stays on this
// thread, or a handle to an actor that moves to another one. The main thread is not one
// of them (M447): what main does itself (a window's loop of events, a server taking
// connections) is never held up behind an actor's work, as a browser keeps work off
// the thread that draws. Actors made at program start stay there (below): module
// constants that every thread sends to.
static Ref placed(Ref cell, int to);

Ref host_spawn(Ref cell) {
  if (shared < 2 || shapes == nullptr || startEnd == 0) return placed(cell, 0);
  return placed(cell, 1 + (int)(nextPlace++ % (shared - 1)));
}

// cores: how many cores the processor has (M456).
extern "C" int64_t host_cores() {
  long count = (long)std::thread::hardware_concurrency();
  return count > 0 ? count : 1;
}

// pool: a pool of its own `threads` threads (M448); 0 when the program has one thread.
extern "C" int64_t host_pool(int64_t threads) {
  if (shared < 2 || shapes == nullptr) return 0;
  std::lock_guard<std::mutex> lock(poolLock);
  size_t count = (size_t)std::max<int64_t>(threads, 1);
  size_t number = poolCount.load();
  if (workers.size() + count > Threads::capacity) fatal("pool: more than 256 threads");
  ThreadPool &pool = threadPools[number];
  pool.first = workers.size();
  pool.count = count;
  for (size_t at = 0; at < count; at++) {
    Worker *one = new Worker();
    one->index = (int)workers.size();
    ensurePipe(*one);
    {
      // The end of the program counts the threads under the gate lock (host_poll).
      std::lock_guard<std::mutex> gated(gate);
      workers.add(one);
    }
    // Before the first actor leaves the main thread no thread runs: they start together.
    if (started) {
      pthread_t made;
      if (!startThread(&made, work, one)) fatal("failed to start a worker thread");
      pthread_detach(made);
    }
  }
  poolCount = number + 1;
  return (int64_t)number;
}

// spawn ... in pool (M448): on one of the pool's threads, in turn.
extern "C" Ref host_spawn_in(Ref cell, int64_t number) {
  if (number <= 0 || (size_t)number >= poolCount.load() || startEnd == 0) return host_spawn(cell);
  ThreadPool &pool = threadPools[number];
  return placed(cell, (int)(pool.first + pool.next++ % pool.count));
}

// Gives the actor to thread `to`: this cell when it is this thread, or a handle.
static Ref placed(Ref cell, int to) {
  Worker &me = self();
  retain(cell);
  if (workers.size() < 2 || shapes == nullptr) return cell;
  const int32_t *shape = shapeOf(cell);
  uint32_t homeAt = (uint32_t)shape[3 + shape[2]];
  uint32_t idAt = (uint32_t)shape[4 + shape[2]];
  int32_t id = nextActor++;
  word(cell, idAt) = id;
  if (startEnd == 0) {
    // Program start: the actor goes into a module constant that all threads read.
    // It stays on the main thread, and its cell looks like a handle to it right away,
    // so every thread, the main one too, sends it messages through the thread mailbox.
    // The registry holds the cell permanently.
    word(cell, homeAt) = me.index + 1;
    retain(cell);
    me.exported[id] = {cell, 1};
    // Mailboxes work only with worker threads; until the end of start they receive nothing.
    startWorkers();
    return cell;
  }
  if (to == me.index) return cell;
  startWorkers();
  Ref proxy = blank(cell);
  word(proxy, homeAt) = to + 1;
  word(proxy, idAt) = id;
  me.proxies[((uint64_t)(uint32_t)to << 32) | (uint32_t)id] = proxy;
  // The reference to the cell with state passes to the message; it comes back with Ack.
  shareFields(cell, 0);
  post(to, {Adopt, me.index, cell, 0, id});
  return proxy;
}

// A message to an actor on another thread.
int32_t host_post(Ref env) {
  Worker &me = self();
  Ref cell = refAt(env, envCell);
  const int32_t *shape = shapeOf(cell);
  int32_t home = word(cell, (uint32_t)shape[3 + shape[2]]);
  Ref future = refAt(env, envFuture);
  shareFields(env, 0, envFuture, envCell);
  retain(env);
  retain(future);
  post(home - 1, {Call, me.index, env, future, 0});
  return 0;
}

// A value that crosses threads is marked as shared by them instead of copied (M246): every
// object under the reference gets the shared count (2^29 + holders, changed atomically from
// now on) and the lasting "shared" flag, so that nobody changes it in place. On the
// sender's thread, before the message goes: the objects are its own until then. Objects
// already shared or immortal end the walk. A graph with an actor or a future in it is left
// as it was (undone) and goes the old way, copied (M64): those differ by thread.
//
// The walk's lists are as long as the value has objects (a compiler's part: millions), and
// from 16 KB up they are mapped and unmapped: the system's allocator kept such pages, 12 MB
// of them in a tool that had compiled itself (M627).
extern "C++" {
template <class T> struct Mapped {
  typedef T value_type;
  Mapped() = default;
  template <class U> Mapped(const Mapped<U> &) {}
  static bool large(size_t n) { return n * sizeof(T) >= 16384; }
  T *allocate(size_t n) {
    if (!large(n)) return (T *)::operator new(n * sizeof(T));
    void *at = mmap(nullptr, n * sizeof(T), PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
    if (at == MAP_FAILED) throw std::bad_alloc();
    return (T *)at;
  }
  void deallocate(T *at, size_t n) {
    if (large(n)) munmap(at, n * sizeof(T));
    else ::operator delete(at);
  }
  template <class U> bool operator==(const Mapped<U> &) const { return true; }
  template <class U> bool operator!=(const Mapped<U> &) const { return false; }
};
}

static bool shareValue(Ref root) {
  if (root == nullptr || shapes == nullptr) return true;
  std::vector<Ref, Mapped<Ref>> work{root}, marked;
  std::vector<std::pair<Ref, int32_t>, Mapped<std::pair<Ref, int32_t>>> flags;
  bool fine = true;
  while (!work.empty() && fine) {
    Ref ref = work.back();
    work.pop_back();
    uint32_t count = countOf(ref);
    if (count & (immortalCount | sharedCount)) continue;
    const int32_t *shape = shapeOf(ref);
    if (shape[0] != 1 && shape[0] != 2) { fine = false; break; }
    setCount(ref, count + sharedCount);
    marked.push_back(ref);
    int32_t at = flagAt ? flagAt[word(ref, 4)] : 0;
    if (at) {
      flags.push_back({ref, flagWord(ref, at)});
      flagWord(ref, at) = flagOne(at, flagWord(ref, at));
    }
    if (shape[0] == 2) {
      // Bytes and numbers hold no references: a picture is not walked.
      int32_t n = shape[2] ? word(ref, 8) : 0;
      for (int32_t k = 0; k < n; k++)
        for (int32_t r = 0; r < shape[2]; r++) {
          Ref child = refAt(ref, 16 + (uint64_t)(uint32_t)k * (uint32_t)shape[1] + (uint32_t)shape[3 + r]);
          if (child) work.push_back(child);
        }
    } else {
      for (int32_t k = 0; k < shape[2]; k++) {
        Ref child = refAt(ref, (uint32_t)shape[3 + k]);
        if (child) work.push_back(child);
      }
    }
  }
  if (fine) return true;
  for (Ref ref : marked) setCount(ref, countOf(ref) - sharedCount);
  for (auto &f : flags) flagWord(f.first, flagAt[word(f.first, 4)]) = f.second;
  return false;
}

// Marks each reference field of the object from offset from on, except the one at skip.
static void shareFields(Ref object, uint32_t from, uint32_t skipA, uint32_t skipB) {
  const int32_t *shape = shapeOf(object);
  for (int32_t k = 0; k < shape[2]; k++) {
    uint32_t at = (uint32_t)shape[3 + k];
    if (at < from || at == skipA || at == skipB) continue;
    shareValue(refAt(object, at));
  }
}

// The future of a message from another thread has a result: it goes back to the sender.
int32_t host_reply(Ref future) {
  Worker &me = self();
  auto found = me.replies.find(future);
  if (found == me.replies.end()) return 0;
  std::vector<Origin> origins = found->second;
  me.replies.erase(found);
  if (word(future, futureState) == 1) shareFields(future, futureValue);
  for (const Origin &origin : origins) {
    retain(future);
    post(origin.worker, {Reply, me.index, future, origin.future, 0});
  }
  return 0;
}

// After host_poll without a future: 1 when tasks were added to the program's queue.
int64_t host_more() {
  Worker &me = self();
  bool more = me.more;
  me.more = false;
  return more ? 1 : 0;
}

// The value of a module constant: every thread reads its objects, so they stop being counted.
int32_t host_immortal(Ref root) {
  if (shapes == nullptr) return 0;
  std::vector<Ref> todo{root};
  while (!todo.empty()) {
    Ref ref = todo.back();
    todo.pop_back();
    if (ref == nullptr || constant(ref)) continue;
    if (!fixedObjects.insert(ref).second) continue;
    if (startEnd != 0) fatal("runtime: module constant computed after program start");
    word(ref, 0) = (int32_t)immortalCount;
    // The flag right away: the program does not write to an object that already has it.
    if (flagAt && flagAt[word(ref, 4)]) {
      int32_t at = flagAt[word(ref, 4)];
      flagWord(ref, at) = flagOne(at, flagWord(ref, at));
    }
    const int32_t *shape = shapeOf(ref);
    if (shape[0] == 2) {
      for (int32_t k = 0; k < word(ref, 8); k++)
        for (int32_t r = 0; r < shape[2]; r++) todo.push_back(refAt(ref, 16 + (uint64_t)(uint32_t)k * (uint32_t)shape[1] + (uint32_t)shape[3 + r]));
    } else if (shape[0] != 0) {
      for (int32_t k = 0; k < shape[2]; k++) todo.push_back(refAt(ref, (uint32_t)shape[3 + k]));
    }
  }
  return 0;
}

// Called by the program when it frees an actor cell: a handle to an actor from another
// thread reports this to its owner.
void lang_cell_drop(Ref cell) {
  if (shapes == nullptr) return;
  const int32_t *shape = shapeOf(cell);
  int32_t home = word(cell, (uint32_t)shape[3 + shape[2]]);
  if (home == 0) return;
  int32_t id = word(cell, (uint32_t)shape[4 + shape[2]]);
  Worker &me = self();
  me.proxies.erase(((uint64_t)(uint32_t)(home - 1) << 32) | (uint32_t)id);
  post(home - 1, {Release, me.index, 0, 0, id});
}

Ref host_error() {
  std::string &text = self().lastError;
  return bytesOf(text.data(), text.size());
}

// The kind of the last error (errorKind), paired with host_error.
int64_t host_error_kind() { return self().lastKind; }

// Sets the error kind host_error_kind gives, for an operation without an error text.
static void noteKind(int64_t kind) { self().lastKind = kind; }

// --- program environment (std/env, M116) ---

// Text as valid UTF-8: every invalid byte becomes the character U+FFFD.
static std::string lossyUtf8(const char *text, size_t size) {
  std::string out;
  size_t k = 0;
  while (k < size) {
    unsigned char c = (unsigned char)text[k];
    size_t length = c < 0x80 ? 1 : (c >> 5) == 6 ? 2 : (c >> 4) == 14 ? 3 : (c >> 3) == 30 ? 4 : 0;
    bool ok = length > 0 && k + length <= size;
    for (size_t j = 1; ok && j < length; j++) ok = ((unsigned char)text[k + j] >> 6) == 2;
    if (ok && length > 1) {
      // No overlong encodings, surrogates or numbers above U+10FFFF.
      uint32_t code = c & (0xFF >> (length + 1));
      for (size_t j = 1; j < length; j++) code = (code << 6) | ((unsigned char)text[k + j] & 0x3F);
      uint32_t least = length == 2 ? 0x80 : length == 3 ? 0x800 : 0x10000;
      ok = code >= least && code <= 0x10FFFF && (code < 0xD800 || code > 0xDFFF);
    }
    if (ok) {
      out.append(text + k, length);
      k += length;
    } else {
      out.append("\xEF\xBF\xBD");
      k += 1;
    }
  }
  return out;
}

static Ref textRef(const std::string &text) { return bytesOf(text.data(), text.size()); }

// The text of the latest failure on this thread, for the future of the task it failed.
extern "C" Ref host_failure() { return textRef(lastFailure); }

// await passes on the failure of the task it waited for: this thread's failure text
// becomes that task's (it may have failed on another thread), with no new report.
extern "C" void host_rethrow(Ref text) {
  if (text) lastFailure = std::string((const char *)(text + 16), lengthOf(text));
  throw Panic();
}

// Environment variables as strings NAME=value (type 2: array of strings).
Ref host_env() {
  int count = 0;
  while (environ[count]) count++;
  Ref out = lang_array(count, 8, 2);
  for (int k = 0; k < count; k++) refAt(out, 16 + (uint32_t)k * 8) = textRef(lossyUtf8(environ[k], strlen(environ[k])));
  return out;
}

// Home directory: HOME when it is set and non-empty, otherwise from the user database;
// an empty string when there is none.
Ref host_home() {
  const char *home = getenv("HOME");
  if (home && *home) return textRef(lossyUtf8(home, strlen(home)));
  struct passwd entry, *found = nullptr;
  char buffer[4096];
  if (getpwuid_r(getuid(), &entry, buffer, sizeof buffer, &found) == 0 && found && found->pw_dir) {
    return textRef(lossyUtf8(found->pw_dir, strlen(found->pw_dir)));
  }
  return textRef("");
}

// Current directory; an empty string and the reason in host_error on failure (e.g. the directory was removed).
Ref host_current_dir() {
  std::vector<char> buffer(PATH_MAX);
  while (!getcwd(buffer.data(), buffer.size())) {
    if (errno != ERANGE) {
      self().lastError = reason();
      self().lastKind = errorKind;
      return textRef("");
    }
    buffer.resize(buffer.size() * 2);
  }
  return textRef(lossyUtf8(buffer.data(), strlen(buffer.data())));
}

int64_t host_listen(Ref host, int64_t port) {
  errorKind = 0;
  int64_t fd = openSocket(textOf(host), port, true, self().lastError);
  self().lastKind = errorKind;
  return fd;
}

// 32 bits nobody can guess, from the operating system.
int64_t host_random() {
  uint32_t word = 0;
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__)
  arc4random_buf(&word, sizeof word);
#else
  if (getentropy(&word, sizeof word) != 0) { fprintf(stderr, "no random numbers from the system\n"); abort(); }
#endif
  return (int64_t)word;
}

// Clock: milliseconds since the start of 1970.
int64_t host_now() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
}

static int64_t ticks() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

// A future to complete after ms milliseconds. Negative ms: the runtime will not complete
// it itself (the program will). The program may also complete it earlier; such a timer
// stops counting (see host_poll).
int32_t host_timer(int64_t ms, Ref future) {
  if (ms < 0) return 0;
  retain(future);
  self().timers.push_back({ticks() + ms, future});
  return 0;
}

int32_t host_watch(int64_t fd, int32_t writing, Ref future) {
  // Whoever waits for the keyboard sees first what the program has written (as in C).
  if (fd == 0 && !writing) fflush(stdout);
  retain(future);
  self().waiting.push_back({(int)fd, writing != 0, future});
  return 0;
}

static int64_t startJob(std::function<void(Job &)> work) {
  Worker &me = self();
  ensurePipe(me);
  int64_t id = nextJob++;
  Job *job = new Job();
  me.jobs[id] = job;
  me.unfinished++;
  int out = me.pipe[1];
  // Moved, not copied: what it holds may be megabytes to write.
  std::thread([job, id, work = std::move(work), out] {
    errorKind = 0;
    work(*job);
    job->kind = errorKind;
    // The number of the finished job wakes host_poll.
    while (write(out, &id, sizeof id) < 0 && errno == EINTR) {}
  }).detach();
  return id;
}

static bool readWhole(int fd, Job &job);

int64_t host_read_start(Ref path) {
  std::string name = textOf(path);
  return startJob([name](Job &job) {
    int file = open(name.c_str(), O_RDONLY | O_CLOEXEC);
    if (file < 0) { job.error = reason(); return; }
    job.hasBytes = readWhole(file, job);
    close(file);
  });
}

int64_t host_write_start(Ref path, Ref data) {
  std::string name = textOf(path);
  auto bytes = std::make_shared<Blob>(data);
  return startJob([name, bytes](Job &job) { job.number = writeFile(name, *bytes, job.error) ? 1 : 0; });
}

// Names in a directory without "." and "..", in byte order, each terminated by byte 0.
static bool listDirectory(const std::string &path, std::string &all, std::string &error) {
  DIR *dir = opendir(path.c_str());
  if (!dir) {
    error = reason();
    return false;
  }
  std::vector<std::string> names;
  errno = 0;
  while (struct dirent *entry = readdir(dir)) {
    std::string name = entry->d_name;
    if (name != "." && name != "..") names.push_back(name);
  }
  bool failed = errno != 0;
  if (failed) error = reason();
  closedir(dir);
  std::sort(names.begin(), names.end());
  for (const std::string &name : names) all.append(name).push_back('\0');
  return !failed;
}

int64_t host_list_start(Ref path) {
  std::string name = textOf(path);
  return startJob([name](Job &job) { job.hasBytes = listDirectory(name, job.bytes, job.error); });
}

// What is at the path, after following links: 1 file, 2 directory, 3 something else, 0 error.
int64_t host_kind_start(Ref path) {
  std::string name = textOf(path);
  return startJob([name](Job &job) {
    struct stat info;
    if (stat(name.c_str(), &info) != 0) {
      job.error = reason();
      job.number = 0;
    } else {
      job.number = S_ISREG(info.st_mode) ? 1 : S_ISDIR(info.st_mode) ? 2 : 3;
    }
  });
}

// A directory together with missing directories on the way. A directory that already exists is not
// an error (also when it was created at the same moment from elsewhere); a file at that path is.
static bool createDirectory(const std::string &path, std::string &error) {
  for (size_t at = 1; at <= path.size(); at++) {
    if (at < path.size() && path[at] != '/') continue;
    if (mkdir(path.substr(0, at).c_str(), 0777) != 0 && errno != EEXIST && errno != EISDIR) {
      error = reason();
      return false;
    }
  }
  struct stat info;
  if (stat(path.c_str(), &info) != 0) {
    error = reason();
    return false;
  }
  if (!S_ISDIR(info.st_mode)) {
    errno = EEXIST;
    error = reason();
    return false;
  }
  return true;
}

// Removes name in directory parent together with its contents. Does not follow links:
// it opens a directory with O_NOFOLLOW and removes through the handle, so replacing a directory with
// a link meanwhile will not lead the removal outside the tree (cf. CVE-2022-21658).
static bool removeTree(int parent, const char *name) {
  if (unlinkat(parent, name, 0) == 0) return true;
  if (errno != EPERM && errno != EISDIR) return false;
  int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return false;
  DIR *dir = fdopendir(fd);
  if (!dir) {
    close(fd);
    return false;
  }
  std::vector<std::string> names;
  errno = 0;
  while (struct dirent *entry = readdir(dir)) {
    std::string inner = entry->d_name;
    if (inner != "." && inner != "..") names.push_back(inner);
  }
  bool ok = errno == 0;
  for (size_t i = 0; ok && i < names.size(); i++) ok = removeTree(fd, names[i].c_str());
  int failed = errno;
  closedir(dir);
  errno = failed;
  return ok && unlinkat(parent, name, AT_REMOVEDIR) == 0;
}

static bool removeAll(std::string path, std::string &error) {
  // A trailing slash would make the system follow a link.
  while (path.size() > 1 && path.back() == '/') path.pop_back();
  size_t slash = path.rfind('/');
  std::string last = slash == std::string::npos ? path : path.substr(slash + 1);
  bool ok = false;
  if (last == "" || last == "." || last == "..") errno = EINVAL;
  else ok = removeTree(AT_FDCWD, path.c_str());
  if (!ok) error = reason();
  return ok;
}

int64_t host_create_dir_start(Ref path) {
  std::string name = textOf(path);
  return startJob([name](Job &job) { job.number = createDirectory(name, job.error) ? 1 : 0; });
}

// A file, a link (itself, not what it points to) or an empty directory.
int64_t host_remove_start(Ref path) {
  std::string name = textOf(path);
  return startJob([name](Job &job) {
    job.number = remove(name.c_str()) == 0 ? 1 : 0;
    if (job.number == 0) job.error = reason();
  });
}

// A file or directory moved to another path, replacing a file there (rename, M457).
int64_t host_rename_start(Ref from, Ref to) {
  std::string source = textOf(from), target = textOf(to);
  return startJob([source, target](Job &job) {
    job.number = rename(source.c_str(), target.c_str()) == 0 ? 1 : 0;
    if (job.number == 0) job.error = reason();
  });
}

// What is at the path, after following links (M457): bytes of three 64-bit numbers,
// little-endian: the kind (1 file, 2 directory, 3 something else), the size in bytes
// and the time of the last change in milliseconds since 1970.
int64_t host_info_start(Ref path) {
  std::string name = textOf(path);
  return startJob([name](Job &job) {
    struct stat info;
    if (stat(name.c_str(), &info) != 0) {
      job.error = reason();
      job.hasBytes = false;
      return;
    }
#ifdef __APPLE__
    int64_t changed = (int64_t)info.st_mtimespec.tv_sec * 1000 + info.st_mtimespec.tv_nsec / 1000000;
#else
    int64_t changed = (int64_t)info.st_mtim.tv_sec * 1000 + info.st_mtim.tv_nsec / 1000000;
#endif
    int64_t numbers[3] = {S_ISREG(info.st_mode) ? 1 : S_ISDIR(info.st_mode) ? 2 : 3, (int64_t)info.st_size, changed};
    job.bytes.clear();
    for (int64_t number : numbers)
      for (int k = 0; k < 8; k++) job.bytes.push_back((char)((uint64_t)number >> (8 * k) & 255));
    job.hasBytes = true;
  });
}

int64_t host_remove_all_start(Ref path) {
  std::string name = textOf(path);
  return startJob([name](Job &job) { job.number = removeAll(name, job.error) ? 1 : 0; });
}

// A program with arguments, environment entries, directory, input and mode (M121,
// runProcess). The job has no bytes when the program could not be started.
int64_t host_process_start(Ref command, Ref env, Ref dir, Ref input, int64_t mode) {
  std::vector<std::string> texts = textsOf(command), vars = textsOf(env);
  std::string where = textOf(dir), given = textOf(input);
  // What the program has already printed must go out before the output of the started program.
  fflush(stdout);
  return startJob([texts, vars, where, given, mode](Job &job) {
    job.hasBytes = runProcess(texts, vars, where, given, mode, job.bytes, job.error);
  });
}

// --- a running child (Command.start, M467) ---
//
// The child's standard input and output are one end of a socket pair: the program
// reads and writes the other end as a std/net connection, without waiting in a system
// call. With mode bit 0 its standard error is a second socket pair; otherwise it is
// this program's. The child runs in a process group of its own, so that a signal
// reaches what it started too (an agent's adapter starts the agent).
// Ends a child with this program, however this program goes: leaving in good order, a crash and
// SIGKILL alike (M587). A small process of its own waits for whichever goes first; when that is
// this program, the child's group is asked to end, and 3 s later made to.
// The waiting itself: system calls only.
#ifdef __APPLE__
static void watchChild(pid_t child, pid_t self) {
  int queue = kqueue();
  struct kevent changes[2], event;
  EV_SET(&changes[0], child, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, nullptr);
  EV_SET(&changes[1], self, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, nullptr);
  if (queue < 0 || kevent(queue, &changes[0], 1, nullptr, 0, nullptr) != 0) _exit(0);
  // This program may have gone before it was watched.
  if (kevent(queue, &changes[1], 1, nullptr, 0, nullptr) == 0) {
    int got;
    while ((got = kevent(queue, nullptr, 0, &event, 1, nullptr)) < 0 && errno == EINTR) {}
    if (got < 1 || event.ident == (uintptr_t)child) _exit(0);
  }
  kill(-child, SIGTERM);
  struct timespec patience = {3, 0};
  if (kevent(queue, nullptr, 0, &event, 1, &patience) == 0) kill(-child, SIGKILL);
  _exit(0);
}
#endif

// The watcher's first argument when it is this program started anew.
static const char *watcherWord = "--lang-end-child-with";

// The watcher is this program started anew, which only waits (main). It was a fork (M587),
// which held all of this program's memory as it was then for as long as the child lived:
// nothing this program freed went back to the system and every page it wrote to again was
// kept twice (M626: the app with two agents, 150 MB). Since M628 nothing here forks: the
// watcher is started as any child is, in a session of its own and with no open file, and a
// thread that does nothing else waits for it, so that it leaves no entry behind when it ends.
// False when it could not be started.
#ifdef __APPLE__
static void *reapWatcher(void *given) {
  int status;
  while (waitpid((pid_t)(intptr_t)given, &status, 0) < 0 && errno == EINTR) {}
  return nullptr;
}
#endif

static bool endChildWithThis(pid_t child) {
#ifdef __APPLE__
  char path[4096];
  uint32_t room = sizeof path;
  if (_NSGetExecutablePath(path, &room) != 0) return false;
  char childText[24], selfText[24];
  snprintf(childText, sizeof childText, "%d", (int)child);
  snprintf(selfText, sizeof selfText, "%d", (int)getpid());
  char *const anew[] = {path, (char *)watcherWord, childText, selfText, nullptr};
  char *const none[] = {nullptr};
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  for (int fd = 0; fd < 3; fd++) posix_spawn_file_actions_addopen(&actions, fd, "/dev/null", O_RDWR, 0);
  posix_spawnattr_t attributes;
  posix_spawnattr_init(&attributes);
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT);
  pid_t watcher;
  int failed = posix_spawn(&watcher, path, &actions, &attributes, anew, none);
  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attributes);
  if (failed != 0) { errno = failed; return false; }
  pthread_attr_t small;
  pthread_attr_init(&small);
  pthread_attr_setstacksize(&small, 65536);
  pthread_attr_setdetachstate(&small, PTHREAD_CREATE_DETACHED);
  pthread_t reaper;
  pthread_create(&reaper, &small, reapWatcher, (void *)(intptr_t)watcher);
  pthread_attr_destroy(&small);
#endif
  return true;
}

static bool startChild(const std::vector<std::string> &command, const std::vector<std::string> &env,
                       const std::string &dir, int64_t mode, std::string &out, std::string &error) {
  if (command.empty()) {
    error = "empty command";
    errorKind = 0;
    return false;
  }
  std::string program;
  if (!findProgram(command[0], program)) {
    error = "program not found";
    errorKind = 1;
    return false;
  }
  std::vector<std::string> vars = environmentWith(env, (mode & 18) != 0);
  std::vector<char *> argv, envp;
  for (auto &one : command) argv.push_back((char *)one.c_str());
  argv.push_back(nullptr);
  for (auto &one : vars) envp.push_back((char *)one.c_str());
  envp.push_back(nullptr);
  bool apart = (mode & 1) != 0;
  // mode & 2: a channel for the child's grant requests at its descriptor 3 (std/grant):
  // a datagram socket pair, which keeps messages whole and carries descriptors.
  bool channel = (mode & 2) != 0;
  int io[2] = {-1, -1}, errs[2] = {-1, -1}, chan[2] = {-1, -1};
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, io) != 0 || (apart && socketpair(AF_UNIX, SOCK_STREAM, 0, errs) != 0) ||
      (channel && socketpair(AF_UNIX, SOCK_DGRAM, 0, chan) != 0)) {
    error = reason();
    for (int fd : {io[0], io[1], errs[0], errs[1], chan[0], chan[1]})
      if (fd >= 0) close(fd);
    return false;
  }
  for (int fd : {io[0], io[1], errs[0], errs[1], chan[0], chan[1]})
    if (fd >= 0) closeOnExec(fd);
  // A local datagram may be 2 KB at most on macOS unless the buffers are larger.
  for (int fd : {chan[0], chan[1]}) {
    int room = 65536;
    if (fd >= 0) {
      setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &room, sizeof room);
      setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &room, sizeof room);
    }
  }
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, io[1], 0);
  posix_spawn_file_actions_adddup2(&actions, io[1], 1);
  if (apart) posix_spawn_file_actions_adddup2(&actions, errs[1], 2);
  // mode & 16: with few of this program's variables (forTool).
  // mode & 4: standard error into the same stream as standard output.
  else if ((mode & 4) != 0) posix_spawn_file_actions_adddup2(&actions, io[1], 2);
  if (channel) {
    posix_spawn_file_actions_adddup2(&actions, chan[1], 3);
    // A tool gets no other descriptor of this process: it could build a Connection with
    // any number and read or write what the app holds. Standard error, when it is this
    // process's, is kept.
    if (!apart && (mode & 4) == 0) posix_spawn_file_actions_addinherit_np(&actions, 2);
  }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  if (!dir.empty()) posix_spawn_file_actions_addchdir_np(&actions, dir.c_str());
#pragma clang diagnostic pop
  posix_spawnattr_t attributes;
  posix_spawnattr_init(&attributes);
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETPGROUP | (channel ? POSIX_SPAWN_CLOEXEC_DEFAULT : 0));
  posix_spawnattr_setpgroup(&attributes, 0);
  // What this program printed must go out before what the child prints there.
  fflush(stdout);
  pid_t child;
  int failed = posix_spawn(&child, program.c_str(), &actions, &attributes, argv.data(), envp.data());
  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attributes);
  for (int fd : {io[1], errs[1], chan[1]})
    if (fd >= 0) close(fd);
  // A child that must end with this program does not run without its watcher.
  if (failed == 0 && (mode & 8) != 0 && !endChildWithThis(child)) {
    failed = errno ? errno : EAGAIN;
    kill(-child, SIGKILL);
    int status;
    while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
  }
  if (failed != 0) {
    errno = failed;
    error = reason();
    for (int fd : {io[0], errs[0], chan[0]})
      if (fd >= 0) close(fd);
    return false;
  }
  for (int fd : {io[0], errs[0]}) {
    if (fd < 0) continue;
    nonBlocking(fd);
    noSigpipe(fd);
  }
  // pid, the stream, the error stream and the grant channel (0: none), 4 bytes each,
  // little-endian.
  out.clear();
  for (int64_t value : {(int64_t)child, (int64_t)io[0], (int64_t)(errs[0] < 0 ? 0 : errs[0]), (int64_t)(chan[0] < 0 ? 0 : chan[0])})
    for (int k = 0; k < 4; k++) out.push_back((char)((value >> (8 * k)) & 255));
  return true;
}

// Starts a child (startChild); the job has no bytes when it could not be started.
int64_t host_child_start(Ref command, Ref env, Ref dir, int64_t mode) {
  std::vector<std::string> texts = textsOf(command), vars = textsOf(env);
  std::string where = textOf(dir);
  return startJob([texts, vars, where, mode](Job &job) {
    job.hasBytes = startChild(texts, vars, where, mode, job.bytes, job.error);
  });
}

// signal 0: a job that waits for the child to end; its number is the status as
// runProcess gives it (the exit code, or 256 + the signal). Otherwise sends the signal
// to the child's process group at once and starts no job (the result is 0).
int64_t host_child_wait_start(int64_t pid, int64_t signal) {
  if (signal > 0) {
    kill(-(pid_t)pid, (int)signal);
    return 0;
  }
  return startJob([pid](Job &job) {
    int status = 0;
    pid_t done;
    while ((done = waitpid((pid_t)pid, &status, 0)) < 0 && errno == EINTR) {}
    job.number = done < 0 ? 256 + 9 : WIFSIGNALED(status) ? 256 + WTERMSIG(status) : WEXITSTATUS(status);
  });
}

// --- Grants (std/grant, std/toolhost; M525) ---
//
// A tool asks the app for a permission over the channel at its descriptor 3 (a datagram
// socket the app made when it started it, host_child_start with mode & 2). A message is
// text; a reply may carry one descriptor (SCM_RIGHTS): the folder the person picked,
// opened by the app. So the tool's process never opens a path the person did not give.

static std::mutex grantAsking;    // one request and its reply at a time

// The tool sandbox (M529). A tool the app starts (std/toolhost, LANG_SANDBOX=1 in its
// environment) runs under the macOS sandbox before any of its code: it may read the
// system's libraries and nothing else, write nothing, connect and listen nowhere. What
// it holds comes from the app: descriptors, and for a folder a sandbox extension (the
// token the system's Open panel gives an app for the file the person picked) that opens
// that folder alone. A compiled tool enters it in main; under the JIT, host_jit_become
// enters it after compiling, before the tool's code runs.
#ifdef __APPLE__
extern "C" int sandbox_init(const char *profile, uint64_t flags, char **errorbuf);
extern "C" char *sandbox_extension_issue_file(const char *extension_class, const char *path, uint32_t flags);
extern "C" int64_t sandbox_extension_consume(const char *token);
#endif

static const char *toolProfile =
    "(version 1)"
    "(deny default)"
    "(allow file-read* (subpath \"/usr/lib\") (subpath \"/usr/share\") (subpath \"/System\")"
    "  (subpath \"/private/var/db/timezone\") (subpath \"/Library/Apple\") (literal \"/dev/null\")"
    "  (literal \"/dev/urandom\") (literal \"/dev/random\"))"
    "(allow file-write-data (literal \"/dev/null\"))"
    "(allow file-read-metadata (literal \"/\") (subpath \"/private/var/db/timezone\") (literal \"/private\") (literal \"/private/var\") (literal \"/private/var/db\") (literal \"/etc\") (literal \"/private/etc/localtime\") (literal \"/var\"))"
    // Of the kernel's values only what the system's libraries need: not the other processes
    // and their command lines (M593).
    "(allow sysctl-read (sysctl-name-prefix \"hw.\") (sysctl-name \"kern.ostype\") (sysctl-name \"kern.osrelease\")"
    "  (sysctl-name \"kern.osversion\") (sysctl-name \"kern.osproductversion\") (sysctl-name \"kern.version\") (sysctl-name \"kern.argmax\"))"
    // Allowed unless denied, whatever the default: others' command lines come this way too.
    "(deny process-info*)"
    "(allow process-info* (target self))"
    "(deny file-test-existence)"
    "(allow file-test-existence (subpath \"/usr/lib\") (subpath \"/usr/share\") (subpath \"/System\") (subpath \"/Library/Apple\")"
    "  (extension \"com.apple.app-sandbox.read\") (extension \"com.apple.app-sandbox.read-write\"))"
    "(allow file-read* (extension \"com.apple.app-sandbox.read\") (extension \"com.apple.app-sandbox.read-write\"))"
    "(allow file-write* (extension \"com.apple.app-sandbox.read-write\"))";

static void enterSandbox() {
  const char *wanted = getenv("LANG_SANDBOX");
  if (!wanted || strcmp(wanted, "1") != 0) return;
#ifdef __APPLE__
  char *error = nullptr;
  if (sandbox_init(toolProfile, 0, &error) != 0) {
    fprintf(stderr, "panic: the tool sandbox could not be entered: %s\n", error ? error : "?");
    _exit(2);
  }
#else
  fprintf(stderr, "panic: no tool sandbox on this system\n");
  _exit(2);
#endif
}

// A tool does not outlive the app that started it (M584): nothing else tells one that computes
// or sleeps that the app was killed, and it would go on unseen.
static void endWithParent() {
#ifdef __APPLE__
  const char *wanted = getenv("LANG_SANDBOX");
  if (!wanted || strcmp(wanted, "1") != 0) return;
  pid_t parent = getppid();
  int queue = kqueue();
  struct kevent change;
  EV_SET(&change, parent, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, nullptr);
  // The parent may have gone before it was watched: launchd is the parent then.
  if (parent == 1 || queue < 0 || kevent(queue, &change, 1, nullptr, 0, nullptr) != 0 || getppid() != parent) _exit(1);
  std::thread([queue] {
    struct kevent event;
    int got;
    while ((got = kevent(queue, nullptr, 0, &event, 1, nullptr)) < 0 && errno == EINTR) {}
    if (got > 0) _exit(1);
  }).detach();
#endif
}

// Sends text (and the descriptor attach when >= 0) as one message.
static bool sendMessage(int fd, const std::string &text, int attach, std::string &error) {
  struct iovec part = {(void *)text.data(), text.size()};
  struct msghdr message = {};
  message.msg_iov = &part;
  message.msg_iovlen = 1;
  alignas(struct cmsghdr) char room[CMSG_SPACE(sizeof(int))];
  if (attach >= 0) {
    memset(room, 0, sizeof room);
    message.msg_control = room;
    message.msg_controllen = sizeof room;
    struct cmsghdr *head = CMSG_FIRSTHDR(&message);
    head->cmsg_level = SOL_SOCKET;
    head->cmsg_type = SCM_RIGHTS;
    head->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(head), &attach, sizeof(int));
  }
  ssize_t sent;
  while ((sent = sendmsg(fd, &message, 0)) < 0 && errno == EINTR) {}
  if (sent < 0) { error = reason(); return false; }
  return true;
}

// Waits for one message: its text, and the descriptor it carried (-1: none). An empty
// read with no error: the other side has gone.
static bool receiveMessage(int fd, std::string &text, int64_t &carried, std::string &error, int flags) {
  std::vector<char> buffer(65536);
  struct iovec part = {buffer.data(), buffer.size()};
  struct msghdr message = {};
  message.msg_iov = &part;
  message.msg_iovlen = 1;
  alignas(struct cmsghdr) char room[CMSG_SPACE(sizeof(int) * 4)];
  message.msg_control = room;
  message.msg_controllen = sizeof room;
  ssize_t got;
  while ((got = recvmsg(fd, &message, flags)) < 0 && errno == EINTR) {}
  if (got < 0) { error = reason(); return false; }
  if (got == 0 && message.msg_controllen == 0) { error = "the other side has gone"; return false; }
  carried = -1;
  for (struct cmsghdr *head = CMSG_FIRSTHDR(&message); head; head = CMSG_NXTHDR(&message, head)) {
    if (head->cmsg_level != SOL_SOCKET || head->cmsg_type != SCM_RIGHTS) continue;
    int count = (int)((head->cmsg_len - CMSG_LEN(0)) / sizeof(int));
    for (int k = 0; k < count; k++) {
      int one;
      memcpy(&one, CMSG_DATA(head) + k * sizeof(int), sizeof(int));
      // The first is kept; more than one is not part of the protocol.
      if (carried < 0) { carried = one; closeOnExec(one); } else close(one);
    }
  }
  text.assign(buffer.data(), (size_t)got);
  return true;
}

// A message as host_grant_start gives it: the descriptor plus 1 in 4 bytes, the text.
static bool receiveWhole(int fd, Job &job, int flags) {
  std::string text;
  int64_t carried = -1;
  if (!receiveMessage(fd, text, carried, job.error, flags)) return false;
  for (int k = 0; k < 4; k++) job.bytes.push_back((char)(((carried + 1) >> (8 * k)) & 255));
  job.bytes += text;
  return true;
}

// op 1 (a tool): sends text on descriptor 3 and waits for the reply. The job's bytes:
//   the descriptor it carried plus 1 (0: none) in 4 bytes, little-endian, then its text.
// op 2 (the app): the message waiting on fd (after hostReady says it is readable; it
//   does not wait): bytes as above. Nothing there or the tool gone: an error.
// op 3 (the app): sends text on fd with the descriptor attach (-1: none).
// op 4 (the app): opens the directory at the path in text, for attaching; number: the
//   descriptor.
// op 7 (a tool): consumes the sandbox extension in text (the app sent it with a folder).
// op 8 (the app): issues a sandbox extension for the path in text, for reading and
//   writing when attach is 1, for reading when 0: the job's bytes are its token.
// op 10 (the app): shared memory of fd bytes, for the pixels of a tool's panel (M544);
//   number: its descriptor, for attaching. Its size cannot be changed any more, so no
//   side can take it from under the other. Read and written by host_folder_start 8, 9.
// op 11 (a tool): waiting for socket fd does not keep the program running.
// op 12 (the app): the path in text with no link in it, as the sandbox takes paths; op 13:
//   the whole path of the program named in text. The job's bytes.
// op 5: closes descriptor fd.
// op 6: ends the sending half of socket fd (shutdown SHUT_WR), for every holder of it:
//   a program run for a tool gets the end of its input.
int64_t host_grant_start(int64_t op, int64_t fd, Ref text, int64_t attach) {
  std::string words = textOf(text);
  return startJob([op, fd, words, attach](Job &job) {
    job.number = -1;
    switch (op) {
      case 1: {
        std::lock_guard<std::mutex> one(grantAsking);
        int type = 0;
        socklen_t size = sizeof type;
        if (getsockopt(3, SOL_SOCKET, SO_TYPE, &type, &size) != 0 || type != SOCK_DGRAM) {
          job.error = "no app to ask: this tool was not started by the tool app";
          return;
        }
        if (!sendMessage(3, words, -1, job.error)) return;
        job.hasBytes = receiveWhole(3, job, 0);
        return;
      }
      case 2:
        job.hasBytes = receiveWhole((int)fd, job, MSG_DONTWAIT);
        return;
      case 3:
        job.hasBytes = sendMessage((int)fd, words, (int)attach, job.error);
        return;
      case 4: {
        int dir = open(words.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (dir < 0) { job.error = reason(); return; }
        job.number = dir;
        job.hasBytes = true;
        return;
      }
      case 5:
        close((int)fd);
        job.hasBytes = true;
        return;
      case 6:
        shutdown((int)fd, SHUT_WR);
        job.hasBytes = true;
        return;
      case 10: {
        static std::atomic<int> made{0};
        std::string name = "/lang-" + std::to_string(getpid()) + "-" + std::to_string(made++);
        int memory = shm_open(name.c_str(), O_RDWR | O_CREAT | O_EXCL, 0600);
        if (memory < 0) { job.error = reason(); return; }
        shm_unlink(name.c_str());
        closeOnExec(memory);
        if (ftruncate(memory, (off_t)fd) != 0) { job.error = reason(); close(memory); return; }
        job.number = memory;
        job.hasBytes = true;
        return;
      }
      case 12: {
        char *real = realpath(words.c_str(), nullptr);
        if (!real) { job.error = reason(); return; }
        job.bytes = real;
        free(real);
        job.hasBytes = true;
        return;
      }
      case 13:
        job.hasBytes = findProgram(words, job.bytes);
        if (!job.hasBytes) job.error = "program not found";
        return;
      case 11:
        if (fd >= 0 && fd < 65536) background[fd] = true;
        job.hasBytes = true;
        return;
      case 9: {
        // A connected pair of stream sockets (a tool's panel, M531): the app keeps one end
        // and hands the other over; the number holds both, the first in the high half.
        int pair[2];
        if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) { job.error = reason(); return; }
        for (int end : pair) {
          fcntl(end, F_SETFD, FD_CLOEXEC);
          nonBlocking(end);
          noSigpipe(end);
        }
        job.number = ((int64_t)pair[0] << 32) | pair[1];
        job.hasBytes = true;
        return;
      }
#ifdef __APPLE__
      case 7:
        if (sandbox_extension_consume(words.c_str()) < 0) { job.error = "the folder's sandbox extension was refused"; return; }
        job.hasBytes = true;
        return;
      case 8: {
        char *token = sandbox_extension_issue_file(attach == 1 ? "com.apple.app-sandbox.read-write" : "com.apple.app-sandbox.read", words.c_str(), 0);
        if (!token) { job.error = "no sandbox extension for " + words; return; }
        job.bytes = token;
        free(token);
        job.hasBytes = true;
        return;
      }
#endif
      default:
        job.error = "unknown grant operation";
    }
  });
}

// --- The graphics card (std/scene/device, M607) ---
//
// Only the 3D helper (scene/main.yolo) is linked with something that draws, gpu/device.cpp,
// whose gpuDo replaces this one. Everywhere else, and in a helper built without Dawn, there
// is no 3D; with LANG_GPU=stub there is one that takes everything and draws only the
// background, so that all but the pictures can be tested on any machine.
extern "C" __attribute__((weak)) bool gpuDo(int64_t op, int64_t a, int64_t b, const std::string &data, std::string &bytes, std::string &error) {
  static std::map<int64_t, std::string> frames;
  const char *stub = getenv("LANG_GPU");
  if (!stub || strcmp(stub, "stub") != 0) { error = "this build of YOLO has no 3D"; return false; }
  if (op == 1) bytes.assign(1, 0);
  if (op == 5) {
    float light[3];
    memcpy(light, data.data() + 96, sizeof light);
    std::string pixel;
    for (float v : light) pixel.push_back((char)(int)((v <= 0.0031308f ? v * 12.92f : 1.055f * std::pow(v, 1 / 2.4f) - 0.055f) * 255 + 0.5f));
    pixel.push_back((char)255);
    std::string &frame = frames[a];
    frame.clear();
    for (int64_t k = 0; k < (b >> 32) * (b & 0xFFFFFFFF); k++) frame += pixel;
    bytes.assign(4, 0);
  }
  if (op == 6) bytes = frames[a];
  return true;
}

// op 0: from here on the program is as closed in as a tool (toolProfile). What the graphics
//   card needs from the system was opened before. The other operations are gpuDo's.
int64_t host_gpu_start(int64_t op, int64_t a, Ref data, int64_t b) {
  std::string given = textOf(data);
  return startJob([op, a, b, given](Job &job) {
    if (op == 0) {
#ifdef __APPLE__
      char *error = nullptr;
      // As a tool, and one service more: the system's translator of the card's programs. What
      // is known to need it is done before (gpu/device.cpp, rehearse), but a driver asks for
      // it when it sees fit, and ends the process that cannot reach it. It takes a program
      // and gives back its translation, in a process of its own; browsers let the process
      // that draws web pages reach it too.
      std::string profile = std::string(toolProfile) + "(allow mach-lookup (global-name \"com.apple.MTLCompilerService\") (xpc-service-name \"com.apple.MTLCompilerService\"))";
      job.hasBytes = sandbox_init(profile.c_str(), 0, &error) == 0;
      if (!job.hasBytes) job.error = error ? error : "the sandbox could not be entered";
#else
      job.error = "no sandbox on this system";
#endif
      return;
    }
    job.hasBytes = gpuDo(op, a, b, given, job.bytes, job.error);
  });
}

// The directory that holds the last name of path, reached from dir one name at a time
// without following a link; the last name in last. A path that is absolute, empty, or has
// an empty name, "." or ".." in it is refused, so nothing leads out of dir. The result
// is a new descriptor (the caller closes it), or -1 with the reason in error.
static int beneath(int dir, const std::string &path, std::string &last, std::string &error) {
  std::vector<std::string> names;
  size_t start = 0;
  if (path.empty() || path[0] == '/') { error = "not a path inside the folder: " + path; return -1; }
  for (size_t at = 0; at <= path.size(); at++) {
    if (at < path.size() && path[at] != '/') continue;
    std::string name = path.substr(start, at - start);
    if (name.empty() || name == "." || name == "..") { error = "not a path inside the folder: " + path; return -1; }
    names.push_back(name);
    start = at + 1;
  }
  int now = dup(dir);
  if (now < 0) { error = reason(); return -1; }
  for (size_t k = 0; k + 1 < names.size(); k++) {
    int next = openat(now, names[k].c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    int lost = errno;
    close(now);
    if (next < 0) {
      errno = lost;
      error = lost == ELOOP || lost == ENOTDIR ? "a link or a file on the way: " + path : reason();
      return -1;
    }
    now = next;
  }
  last = names.back();
  return now;
}

// Reads all of an open file.
static bool readAll(int fd, std::string &out, std::string &error) {
  char buffer[65536];
  ssize_t got;
  while ((got = read(fd, buffer, sizeof buffer)) != 0) {
    if (got < 0) {
      if (errno == EINTR) continue;
      error = reason();
      return false;
    }
    out.append(buffer, (size_t)got);
  }
  return true;
}

// A file operation inside the directory dir (a folder a tool was granted); path is
// relative to it and may not lead out (beneath). The answer as a job's:
// op 1 read: bytes. op 2 write data (replaces the file). op 3 list: names each ended by
//   byte 0, in byte order. op 4 kind: number 1 file, 2 directory, 3 something else, 0
//   nothing there. op 5 create the directory (and missing ones on the way). op 6 remove
//   a file or an empty directory. op 7 open the directory there: number, the descriptor.
// path "" stands for dir itself in list and open.
// On shared memory dir (host_grant_start 10): op 8 writes data at its start; op 9 gives as
//   many bytes from its start as the number in path says.
// op 10, with no dir: the file at path, any path, mapped (mappedFile).
// All of an open file as a job's bytes: a large one into memory of its size (Job.region).
static bool readWhole(int fd, Job &job) {
  struct stat info;
  if (fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size < (1 << 20)) return readAll(fd, job.bytes, job.error);
  size_t room = (size_t)info.st_size;
  void *made = mmap(nullptr, room, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
  if (made == MAP_FAILED) return readAll(fd, job.bytes, job.error);
  job.region = (char *)made;
  job.room = room;
  while (job.held < room) {
    ssize_t got = read(fd, job.region + job.held, room - job.held);
    if (got < 0 && errno == EINTR) continue;
    if (got < 0) { job.error = reason(); return false; }
    if (got == 0) return true;
    job.held += (size_t)got;
  }
  // It grew meanwhile: the rest is appended the plain way.
  char more;
  ssize_t extra;
  while ((extra = read(fd, &more, 1)) < 0 && errno == EINTR) {}
  if (extra <= 0) return true;
  job.bytes.assign(job.region, job.held);
  job.bytes.push_back(more);
  munmap(job.region, job.room);
  job.region = nullptr;
  return readAll(fd, job.bytes, job.error);
}

// A file as bytes without reading it (std/fs mapped, M620): its pages come from the system's
// cache when they are touched, and every process that maps the file shares them. The
// bytes are an object like a constant of the program: outside the heap, never freed, never
// written (its count is immortalCount). Its 16 bytes of header end the page before the
// file's first. A file is mapped once: the next asking gets the same object.
static std::mutex mappedLock;
static std::unordered_map<std::string, Ref> mappedFiles;

static Ref mappedFile(const std::string &path, std::string &error) {
  std::lock_guard<std::mutex> hold(mappedLock);
  auto known = mappedFiles.find(path);
  if (known != mappedFiles.end()) return known->second;
  int file = open(path.c_str(), O_RDONLY | O_CLOEXEC);
  if (file < 0) { error = reason(); return 0; }
  struct stat info;
  if (fstat(file, &info) != 0) { error = reason(); close(file); return 0; }
  if (!S_ISREG(info.st_mode) || info.st_size <= 0 || info.st_size > INT32_MAX) {
    errorKind = 0;
    error = "not a file that can be mapped (empty, too large, or not a plain file)";
    close(file);
    return 0;
  }
  size_t page = (size_t)sysconf(_SC_PAGESIZE), size = (size_t)info.st_size;
  size_t room = page + ((size + page - 1) & ~(page - 1));
  char *made = (char *)mmap(nullptr, room, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
  if (made == MAP_FAILED) { error = reason(); close(file); return 0; }
  if (mmap(made + page, size, PROT_READ, MAP_PRIVATE | MAP_FIXED, file, 0) == MAP_FAILED) {
    error = reason();
    munmap(made, room);
    close(file);
    return 0;
  }
  close(file);
  Ref bytes = made + page - 16;
  word(bytes, 0) = (int32_t)immortalCount;
  word(bytes, 4) = 0;
  word(bytes, 8) = (int32_t)size;
  word(bytes, 12) = 0;
  mappedFiles[path] = bytes;
  return bytes;
}

int64_t host_folder_start(int64_t op, int64_t dir, Ref path, Ref data) {
  if (op == 10) {
    std::string name = textOf(path);
    return startJob([name](Job &job) {
      job.number = -1;
      job.ready = mappedFile(name, job.error);
      job.hasBytes = job.ready != 0;
    });
  }
  if (op == 8) {
    // A tool's frame, megabytes many times a second: straight from the program's bytes
    // into the shared memory, here and now. As a job's work it was first copied twice into
    // blocks of its size, which the system went on counting as the tool's after they were
    // given back: some 80 MB for every tool with a panel (M619).
    std::string error;
    size_t size = lengthOf(data);
    struct stat info;
    if (fstat((int)dir, &info) != 0 || size == 0 || (uint64_t)info.st_size < size) {
      error = "not that much shared memory";
    } else {
      void *shared = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_SHARED, (int)dir, 0);
      if (shared == MAP_FAILED) {
        error = reason();
      } else {
        memcpy(shared, data + 16, size);
        munmap(shared, size);
      }
    }
    return startJob([error](Job &job) {
      job.number = -1;
      job.error = error;
      job.hasBytes = error.empty();
    });
  }
  std::string where = textOf(path);
  auto bytes = std::make_shared<Blob>(data);
  return startJob([op, dir, where, bytes](Job &job) {
    job.number = -1;              // op 7: no descriptor unless it opened one
    if (op == 9) {
      size_t size = (size_t)strtoull(where.c_str(), nullptr, 10);
      struct stat info;
      if (fstat((int)dir, &info) != 0 || size == 0 || (uint64_t)info.st_size < size) { job.error = "not that much shared memory"; return; }
      void *shared = mmap(nullptr, size, PROT_READ, MAP_SHARED, (int)dir, 0);
      if (shared == MAP_FAILED) { job.error = reason(); return; }
      // The frame stays mapped until it is taken (host_bytes): nothing is copied here.
      job.region = (char *)shared;
      job.room = job.held = size;
      job.hasBytes = true;
      return;
    }
    if ((op == 3 || op == 7) && where.empty()) {
      // Opened anew: a dup would share its place in the listing with dir and every other copy,
      // so a second list would start where the last one ended (M605).
      int self = openat((int)dir, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
      if (self < 0) { job.error = reason(); return; }
      if (op == 7) { job.number = self; job.hasBytes = true; return; }
      DIR *list = fdopendir(self);
      if (!list) { job.error = reason(); close(self); return; }
      std::vector<std::string> names;
      while (struct dirent *entry = readdir(list)) {
        std::string name = entry->d_name;
        if (name != "." && name != "..") names.push_back(name);
      }
      closedir(list);
      std::sort(names.begin(), names.end());
      for (auto &name : names) job.bytes.append(name).push_back('\0');
      job.hasBytes = true;
      return;
    }
    if (op == 5) {
      // Each name in turn, made when missing; never through a link.
      int now = dup((int)dir);
      size_t start = 0;
      for (size_t at = 0; at <= where.size() && now >= 0; at++) {
        if (at < where.size() && where[at] != '/') continue;
        std::string name = where.substr(start, at - start);
        start = at + 1;
        if (name.empty() || name == "." || name == "..") { job.error = "not a path inside the folder: " + where; close(now); return; }
        if (mkdirat(now, name.c_str(), 0777) != 0 && errno != EEXIST) { job.error = reason(); close(now); return; }
        int next = openat(now, name.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (next < 0) job.error = errno == ELOOP || errno == ENOTDIR ? "a link or a file on the way: " + where : reason();
        close(now);
        now = next;
      }
      if (now < 0) return;
      close(now);
      job.hasBytes = true;
      return;
    }
    std::string last;
    int parent = beneath((int)dir, where, last, job.error);
    if (parent < 0) {
      if (op == 4 && job.error.rfind("not a path", 0) != 0) { job.error.clear(); job.number = 0; job.hasBytes = true; }
      return;
    }
    switch (op) {
      case 1: {
        int file = openat(parent, last.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
        if (file < 0) { job.error = errno == ELOOP ? "a link: " + where : reason(); break; }
        job.hasBytes = readWhole(file, job);
        close(file);
        break;
      }
      case 2: {
        int file = openat(parent, last.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, 0666);
        if (file < 0) { job.error = errno == ELOOP ? "a link: " + where : reason(); break; }
        size_t done = 0;
        bool fine = true;
        while (done < bytes->size) {
          ssize_t put = write(file, bytes->at + done, bytes->size - done);
          if (put < 0) {
            if (errno == EINTR) continue;
            job.error = reason();
            fine = false;
            break;
          }
          done += (size_t)put;
        }
        close(file);
        job.hasBytes = fine;
        break;
      }
      case 3:
      case 7: {
        int inner = openat(parent, last.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (inner < 0) { job.error = errno == ELOOP || errno == ENOTDIR ? "not a folder: " + where : reason(); break; }
        if (op == 7) { job.number = inner; job.hasBytes = true; break; }
        DIR *list = fdopendir(inner);
        if (!list) { job.error = reason(); close(inner); break; }
        std::vector<std::string> names;
        while (struct dirent *entry = readdir(list)) {
          std::string name = entry->d_name;
          if (name != "." && name != "..") names.push_back(name);
        }
        closedir(list);
        std::sort(names.begin(), names.end());
        for (auto &name : names) job.bytes.append(name).push_back('\0');
        job.hasBytes = true;
        break;
      }
      case 4: {
        struct stat info;
        job.number = fstatat(parent, last.c_str(), &info, AT_SYMLINK_NOFOLLOW) != 0 ? 0 : S_ISREG(info.st_mode) ? 1 : S_ISDIR(info.st_mode) ? 2 : 3;
        job.hasBytes = true;
        break;
      }
      case 6: {
        struct stat info;
        if (fstatat(parent, last.c_str(), &info, AT_SYMLINK_NOFOLLOW) != 0) { job.error = reason(); break; }
        if (unlinkat(parent, last.c_str(), S_ISDIR(info.st_mode) ? AT_REMOVEDIR : 0) != 0) { job.error = reason(); break; }
        job.hasBytes = true;
        break;
      }
      default:
        job.error = "unknown folder operation";
    }
    close(parent);
  });
}

// --- TLS (std/tls) ---
//
// The system's TLS does the handshake, checks the certificate against the system's trusted
// roots and encrypts; the program gets the connection as an ordinary socket: one end of a
// socket pair whose other end is carried to and from the TLS connection here. So std/net
// reads, writes, waits for and closes it like any connection.
//
// The library is loaded when the first TLS connection is opened (dlopen), not linked:
// building a program needs no extra flags, and a program without TLS never loads it.
// macOS: Network.framework (TLS 1.3; Secure Transport stops at 1.2 and is deprecated).
// Other systems: not done yet.
#ifdef __APPLE__
struct AppleTls {
  bool loaded = false;
  nw_endpoint_t (*endpointCreateHost)(const char *, const char *);
  nw_parameters_t (*parametersCreateSecureTcp)(nw_parameters_configure_protocol_block_t, nw_parameters_configure_protocol_block_t);
  nw_connection_t (*connectionCreate)(nw_endpoint_t, nw_parameters_t);
  void (*connectionSetQueue)(nw_connection_t, dispatch_queue_t);
  void (*connectionSetStateChangedHandler)(nw_connection_t, nw_connection_state_changed_handler_t);
  void (*connectionStart)(nw_connection_t);
  void (*connectionCancel)(nw_connection_t);
  void (*connectionReceive)(nw_connection_t, uint32_t, uint32_t, nw_connection_receive_completion_t);
  void (*connectionSend)(nw_connection_t, dispatch_data_t, nw_content_context_t, bool, nw_connection_send_completion_t);
  void (*release)(void *);
  nw_error_domain_t (*errorGetErrorDomain)(nw_error_t);
  int (*errorGetErrorCode)(nw_error_t);
  sec_protocol_options_t (*tlsCopySecProtocolOptions)(nw_protocol_options_t);
  nw_parameters_configure_protocol_block_t *defaultConfiguration;
  nw_content_context_t *defaultContext;
  void (*secOptionsSetVerifyBlock)(sec_protocol_options_t, sec_protocol_verify_t, dispatch_queue_t);
  SecTrustRef (*secTrustCopyRef)(sec_trust_t);
  void (*secRelease)(void *);
  OSStatus (*trustSetAnchors)(SecTrustRef, CFArrayRef);
  OSStatus (*trustSetAnchorsOnly)(SecTrustRef, Boolean);
  bool (*trustEvaluate)(SecTrustRef, CFErrorRef *);
  SecCertificateRef (*certificateCreate)(CFAllocatorRef, CFDataRef);
  CFStringRef (*copyErrorMessage)(OSStatus, void *);
  CFDataRef (*dataCreate)(CFAllocatorRef, const UInt8 *, CFIndex);
  CFMutableArrayRef (*arrayCreateMutable)(CFAllocatorRef, CFIndex, const CFArrayCallBacks *);
  void (*arrayAppend)(CFMutableArrayRef, const void *);
  void (*cfRelease)(CFTypeRef);
  Boolean (*stringGetCString)(CFStringRef, char *, CFIndex, CFStringEncoding);
  CFIndex (*errorGetCode)(CFErrorRef);
  CFStringRef (*errorCopyDescription)(CFErrorRef);
  const CFArrayCallBacks *arrayCallbacks;
};

static AppleTls apple;

#define tlsSymbol(library, name, out) ((out = (decltype(out))dlsym(library, name)) != nullptr)

static bool loadTls() {
  static std::mutex once;
  std::lock_guard<std::mutex> lock(once);
  if (apple.loaded) return true;
  void *net = dlopen("/System/Library/Frameworks/Network.framework/Network", RTLD_LAZY | RTLD_LOCAL);
  void *sec = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY | RTLD_LOCAL);
  void *cf = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", RTLD_LAZY | RTLD_LOCAL);
  if (!net || !sec || !cf) return false;
  apple.loaded = tlsSymbol(net, "nw_endpoint_create_host", apple.endpointCreateHost)
    && tlsSymbol(net, "nw_parameters_create_secure_tcp", apple.parametersCreateSecureTcp)
    && tlsSymbol(net, "nw_connection_create", apple.connectionCreate)
    && tlsSymbol(net, "nw_connection_set_queue", apple.connectionSetQueue)
    && tlsSymbol(net, "nw_connection_set_state_changed_handler", apple.connectionSetStateChangedHandler)
    && tlsSymbol(net, "nw_connection_start", apple.connectionStart)
    && tlsSymbol(net, "nw_connection_cancel", apple.connectionCancel)
    && tlsSymbol(net, "nw_connection_receive", apple.connectionReceive)
    && tlsSymbol(net, "nw_connection_send", apple.connectionSend)
    && tlsSymbol(net, "nw_release", apple.release)
    && tlsSymbol(net, "nw_error_get_error_domain", apple.errorGetErrorDomain)
    && tlsSymbol(net, "nw_error_get_error_code", apple.errorGetErrorCode)
    && tlsSymbol(net, "nw_tls_copy_sec_protocol_options", apple.tlsCopySecProtocolOptions)
    && tlsSymbol(net, "_nw_parameters_configure_protocol_default_configuration", apple.defaultConfiguration)
    && tlsSymbol(net, "_nw_content_context_default_message", apple.defaultContext)
    && tlsSymbol(sec, "sec_protocol_options_set_verify_block", apple.secOptionsSetVerifyBlock)
    && tlsSymbol(sec, "sec_trust_copy_ref", apple.secTrustCopyRef)
    && tlsSymbol(sec, "sec_release", apple.secRelease)
    && tlsSymbol(sec, "SecTrustSetAnchorCertificates", apple.trustSetAnchors)
    && tlsSymbol(sec, "SecTrustSetAnchorCertificatesOnly", apple.trustSetAnchorsOnly)
    && tlsSymbol(sec, "SecTrustEvaluateWithError", apple.trustEvaluate)
    && tlsSymbol(sec, "SecCertificateCreateWithData", apple.certificateCreate)
    && tlsSymbol(sec, "SecCopyErrorMessageString", apple.copyErrorMessage)
    && tlsSymbol(cf, "CFDataCreate", apple.dataCreate)
    && tlsSymbol(cf, "CFArrayCreateMutable", apple.arrayCreateMutable)
    && tlsSymbol(cf, "CFArrayAppendValue", apple.arrayAppend)
    && tlsSymbol(cf, "CFRelease", apple.cfRelease)
    && tlsSymbol(cf, "CFStringGetCString", apple.stringGetCString)
    && tlsSymbol(cf, "CFErrorGetCode", apple.errorGetCode)
    && tlsSymbol(cf, "CFErrorCopyDescription", apple.errorCopyDescription)
    && tlsSymbol(cf, "kCFTypeArrayCallBacks", apple.arrayCallbacks);
  return apple.loaded;
}

static std::string textOfCf(CFStringRef text) {
  char buffer[512] = "";
  if (text) apple.stringGetCString(text, buffer, sizeof buffer, kCFStringEncodingUTF8);
  return buffer;
}

// The certificates of a PEM text as DER bytes; false when a block is not valid base64.
static bool pemCertificates(const std::string &pem, std::vector<std::string> &out) {
  static const std::string begin = "-----BEGIN CERTIFICATE-----", end = "-----END CERTIFICATE-----";
  size_t at = 0;
  for (;;) {
    size_t from = pem.find(begin, at);
    if (from == std::string::npos) return true;
    size_t to = pem.find(end, from);
    if (to == std::string::npos) return false;
    std::string der;
    uint32_t bits = 0;
    int count = 0;
    for (size_t i = from + begin.size(); i < to; i++) {
      char c = pem[i];
      int value = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26 : c >= '0' && c <= '9' ? c - '0' + 52 : c == '+' ? 62 : c == '/' ? 63 : -1;
      if (c == '=' || c == '\n' || c == '\r' || c == ' ' || c == '\t') continue;
      if (value < 0) return false;
      bits = bits << 6 | (uint32_t)value;
      count += 6;
      if (count >= 8) {
        count -= 8;
        der.push_back((char)(bits >> count & 0xFF));
      }
    }
    if (der.empty()) return false;
    out.push_back(der);
    at = to + end.size();
  }
}

// What the certificate check found wrong (the code of SecTrustEvaluateWithError).
static int64_t trustKind(CFIndex code) {
  switch (code) {
    case errSecCertificateExpired: case errSecCertificateNotValidYet: return 9;
    case errSecHostNameMismatch: return 10;
    default: return 8;
  }
}

static std::string describeNetwork(nw_error_t error, int64_t &kind) {
  int domain = (int)apple.errorGetErrorDomain(error);
  int code = apple.errorGetErrorCode(error);
  char text[256] = "";
  kind = 0;
  if (domain == nw_error_domain_posix) {
    strerror_r(code, text, sizeof text);
    kind = code == ECONNREFUSED ? 3 : code == ETIMEDOUT ? 7 : 0;
  } else if (domain == nw_error_domain_dns) {
    snprintf(text, sizeof text, "unknown host name");
    kind = 5;
  } else if (domain == nw_error_domain_tls) {
    CFStringRef message = apple.copyErrorMessage(code, nullptr);
    std::string found = textOfCf(message);
    if (message) apple.cfRelease(message);
    snprintf(text, sizeof text, "TLS: %s", found.empty() ? "handshake failed" : found.c_str());
    kind = code == errSSLCertExpired || code == errSSLCertNotYetValid ? 9 : code == errSSLHostNameMismatch ? 10
      : code == errSSLXCertChainInvalid || code == errSSLUnknownRootCert || code == errSSLNoRootCert || code == errSSLBadCert ? 8 : 11;
  }
  if (!text[0]) snprintf(text, sizeof text, "network error %d/%d", domain, code);
  return text;
}

// One TLS connection and the socket that carries its data to the program.
struct TlsBridge {
  nw_connection_t connection;
  int fd;                       // this side's end of the socket pair
  dispatch_queue_t queue;       // connection events and data from the server
  dispatch_queue_t sending;     // data from the program
  dispatch_source_t source = nullptr;
  CFMutableArrayRef anchors = nullptr;
};

// Data from the server goes to the program; the write waits when the program does not
// read (its socket is full), which holds back the server.
static void tlsReceive(TlsBridge *bridge) {
  apple.connectionReceive(bridge->connection, 1, 65536, ^(dispatch_data_t content, nw_content_context_t, bool complete, nw_error_t error) {
    bool open = true;
    if (content) {
      open = dispatch_data_apply(content, ^bool(dispatch_data_t, size_t, const void *buffer, size_t size) {
        const char *at = (const char *)buffer;
        while (size > 0) {
          ssize_t sent = write(bridge->fd, at, size);
          if (sent < 0 && errno == EINTR) continue;
          if (sent <= 0) return false;
          at += sent;
          size -= (size_t)sent;
        }
        return true;
      });
    }
    if (open && !complete && !error) {
      tlsReceive(bridge);
      return;
    }
    // The end of the data (or a broken connection): the program reads empty bytes.
    shutdown(bridge->fd, SHUT_WR);
    if (!open) apple.connectionCancel(bridge->connection);
  });
}

// Data from the program goes to the server, one piece at a time: the source rests
// until the piece is sent. The program closing its end cancels the connection.
static void tlsSendFrom(TlsBridge *bridge) {
  dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)bridge->fd, 0, bridge->sending);
  bridge->source = source;
  dispatch_source_set_event_handler(source, ^{
    char buffer[65536];
    ssize_t got = read(bridge->fd, buffer, sizeof buffer);
    if (got < 0 && (errno == EINTR || errno == EAGAIN)) return;
    if (got <= 0) {
      apple.connectionCancel(bridge->connection);
      dispatch_suspend(source);   // nothing more to read; resumed when the connection is gone
      return;
    }
    dispatch_data_t data = dispatch_data_create(buffer, (size_t)got, nullptr, DISPATCH_DATA_DESTRUCTOR_DEFAULT);
    dispatch_suspend(source);
    apple.connectionSend(bridge->connection, data, *apple.defaultContext, false, ^(nw_error_t failed) {
      if (failed) apple.connectionCancel(bridge->connection);
      else dispatch_resume(source);
    });
    dispatch_release(data);
  });
  // After the connection is cancelled: the last user of the bridge frees it.
  dispatch_source_set_cancel_handler(source, ^{
    close(bridge->fd);
    apple.release(bridge->connection);
    if (bridge->anchors) apple.cfRelease(bridge->anchors);
    dispatch_release(bridge->queue);
    dispatch_release(bridge->sending);
    dispatch_release(source);
    delete bridge;
  });
  dispatch_resume(source);
}

// host:port over TLS as a socket of the program; -1 with the reason in error.
static int64_t openTls(const std::string &host, int64_t port, const std::string &roots, std::string &error) {
  if (!loadTls()) {
    error = "the system TLS library could not be loaded";
    return -1;
  }
  std::vector<std::string> ders;
  if (!pemCertificates(roots, ders)) {
    error = "the extra root certificates are not valid PEM";
    return -1;
  }
  CFMutableArrayRef anchors = nullptr;
  if (!ders.empty()) {
    anchors = apple.arrayCreateMutable(nullptr, 0, apple.arrayCallbacks);
    for (const std::string &der : ders) {
      CFDataRef data = apple.dataCreate(nullptr, (const UInt8 *)der.data(), (CFIndex)der.size());
      SecCertificateRef certificate = apple.certificateCreate(nullptr, data);
      apple.cfRelease(data);
      if (!certificate) {
        apple.cfRelease(anchors);
        error = "an extra root certificate is not a valid certificate";
        return -1;
      }
      apple.arrayAppend(anchors, certificate);
      apple.cfRelease(certificate);
    }
  }
  dispatch_queue_t queue = dispatch_queue_create("lang.tls", DISPATCH_QUEUE_SERIAL);
  __block int64_t kind = 0;
  __block std::string why;
  // The certificate is checked here rather than by the default check, which reports every
  // fault as one code: this way the program learns whether the certificate is expired, is
  // for another name or is not trusted. Extra roots are trusted next to the system's.
  nw_parameters_t parameters = apple.parametersCreateSecureTcp(^(nw_protocol_options_t tls) {
    sec_protocol_options_t options = apple.tlsCopySecProtocolOptions(tls);
    apple.secOptionsSetVerifyBlock(options, ^(sec_protocol_metadata_t, sec_trust_t trust, sec_protocol_verify_complete_t done) {
      SecTrustRef ref = apple.secTrustCopyRef(trust);
      if (anchors) {
        apple.trustSetAnchors(ref, anchors);
        apple.trustSetAnchorsOnly(ref, false);
      }
      CFErrorRef fault = nullptr;
      bool ok = apple.trustEvaluate(ref, &fault);
      if (!ok) {
        kind = 8;
        why = "certificate not trusted";
        if (fault) {
          kind = trustKind(apple.errorGetCode(fault));
          CFStringRef text = apple.errorCopyDescription(fault);
          std::string found = textOfCf(text);
          if (text) apple.cfRelease(text);
          if (!found.empty()) why = found;
        }
      }
      if (fault) apple.cfRelease(fault);
      apple.cfRelease(ref);
      done(ok);
    }, queue);
    apple.secRelease(options);
  }, *apple.defaultConfiguration);
  nw_endpoint_t endpoint = apple.endpointCreateHost(host.c_str(), std::to_string(port).c_str());
  nw_connection_t connection = apple.connectionCreate(endpoint, parameters);
  apple.release(endpoint);
  apple.release(parameters);
  TlsBridge *bridge = new TlsBridge{connection, -1, queue, dispatch_queue_create("lang.tls.send", DISPATCH_QUEUE_SERIAL)};
  bridge->anchors = anchors;
  dispatch_semaphore_t settled = dispatch_semaphore_create(0);
  __block bool ready = false;
  __block bool told = false;
  apple.connectionSetQueue(connection, queue);
  apple.connectionSetStateChangedHandler(connection, ^(nw_connection_state_t state, nw_error_t failure) {
    if (state == nw_connection_state_cancelled) {
      // No event follows this one. A bridge with a socket is freed by its source.
      if (bridge->source) {
        dispatch_source_cancel(bridge->source);
        dispatch_resume(bridge->source);
      }
      return;
    }
    if (told) return;
    // Waiting means the system would retry when the network changes (no route, refused,
    // unknown name); a program wants the answer now.
    if (state == nw_connection_state_ready) ready = true;
    else if (state == nw_connection_state_failed || state == nw_connection_state_waiting) {
      int64_t found = 0;
      std::string text = failure ? describeNetwork(failure, found) : "connection failed";
      if (kind == 0) {
        kind = found;
        why = text;
      }
    } else return;
    told = true;
    dispatch_semaphore_signal(settled);
  });
  apple.connectionStart(connection);
  bool timedOut = dispatch_semaphore_wait(settled, dispatch_time(DISPATCH_TIME_NOW, 30LL * NSEC_PER_SEC)) != 0;
  int pair[2] = {-1, -1};
  if (!timedOut && ready && socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) {
    ready = false;
    why = reason();
  }
  int mine = pair[0], theirs = pair[1];
  __block int64_t out = -1;
  // On the connection's queue, so the events above and this decision do not interleave.
  dispatch_sync(queue, ^{
    told = true;
    if (ready && mine >= 0) {
      noSigpipe(mine);
      noSigpipe(theirs);
      nonBlocking(mine);
      bridge->fd = theirs;
      tlsSendFrom(bridge);
      tlsReceive(bridge);
      out = mine;
    } else {
      // Without a socket the bridge has no source to free it: free it here once cancelled.
      apple.connectionSetStateChangedHandler(connection, ^(nw_connection_state_t state, nw_error_t) {
        if (state != nw_connection_state_cancelled) return;
        apple.release(bridge->connection);
        if (bridge->anchors) apple.cfRelease(bridge->anchors);
        dispatch_release(bridge->queue);
        dispatch_release(bridge->sending);
        delete bridge;
      });
      apple.connectionCancel(connection);
    }
  });
  dispatch_release(settled);
  if (out < 0) {
    error = timedOut ? "timed out" : why.empty() ? "connection failed" : why;
    errorKind = timedOut ? 7 : kind;
  }
  return out;
}
#else
static int64_t openTls(const std::string &, int64_t, const std::string &, std::string &error) {
  error = "TLS is not available on this system yet";
  return -1;
}
#endif

int64_t host_tls_connect_start(Ref host, int64_t port, Ref roots) {
  std::string name = textOf(host), extra = textOf(roots);
  return startJob([name, port, extra](Job &job) { job.number = openTls(name, port, extra, job.error); });
}

int64_t host_connect_start(Ref host, int64_t port) {
  std::string name = textOf(host);
  return startJob([name, port](Job &job) { job.number = openSocket(name, port, false, job.error); });
}

// Records who waits for the end of the job.
int32_t host_done(int64_t id, Ref future) {
  Worker &me = self();
  auto found = me.jobs.find(id);
  retain(future);
  if (found == me.jobs.end() || found->second->finished) me.resolved.push_back(future);
  else found->second->future = future;
  return 0;
}

// The job result as bytes (no object: it failed) or a number; the job is removed.
Ref host_bytes(int64_t id) {
  Worker &me = self();
  auto found = me.jobs.find(id);
  if (found == me.jobs.end()) return 0;
  Job *job = found->second;
  Ref out = !job->hasBytes ? 0 : job->ready ? job->ready : job->region ? bytesOf(job->region, job->held) : bytesOf(job->bytes.data(), job->bytes.size());
  me.lastError = job->error;
  me.lastKind = job->kind;
  me.jobs.erase(found);
  delete job;
  return out;
}

int64_t host_number(int64_t id) {
  Worker &me = self();
  auto found = me.jobs.find(id);
  if (found == me.jobs.end()) return -1;
  Job *job = found->second;
  int64_t out = job->number;
  me.lastError = job->error;
  me.lastKind = job->kind;
  me.jobs.erase(found);
  delete job;
  return out;
}

// Called by the task queue when there is nothing to do: waits for a ready socket,
// a finished job or a message from another thread. Returns a future to complete
// (with a reference) or no object: then host_more tells whether tasks were added
// to the queue or the program has nothing left to wait for.
Ref host_poll() {
  Worker &me = self();
  for (;;) {
    if (!me.resolved.empty()) {
      Ref future = me.resolved.front();
      me.resolved.pop_front();
      return future;
    }
    // Ready sockets wake in rounds: all found by one poll wake, in the order of waiting,
    // before the next poll; messages and timers are checked between rounds.
    if (me.turn > 0 && !me.woken.empty()) {
      me.turn--;
      Ref future = me.woken.front().future;
      me.woken.pop_front();
      return future;
    }
    if (started) {
      std::deque<Message> got;
      {
        std::lock_guard<std::mutex> lock(me.box);
        got.swap(me.inbox);
        me.nudged = false;
      }
      for (const Message &one : got) receive(me, one);
      if (!me.resolved.empty()) continue;
      if (me.more) return 0;
    }
    // Timers: those already completed by the program are dropped; the earliest one, if
    // its time has passed, returns its future, and otherwise limits the wait.
    int64_t now = ticks();
    int64_t nearest = -1;
    size_t first = 0;
    for (size_t at = 0; at < me.timers.size();) {
      Timer one = me.timers[at];
      if (word(one.future, futureState) != 0) {
        me.timers.erase(me.timers.begin() + (long)at);
        lang_release(one.future);
        continue;
      }
      if (nearest < 0 || one.deadline < nearest) {
        nearest = one.deadline;
        first = at;
      }
      at++;
    }
    if (nearest >= 0 && nearest <= now) {
      Ref due = me.timers[first].future;
      me.timers.erase(me.timers.begin() + (long)first);
      return due;
    }
    bool waits = false;
    for (const Waiting &one : me.waiting) waits = waits || !inBackground(one.fd);
    bool idle = !waits && me.woken.empty() && me.unfinished == 0 && me.timers.empty();
    if (!started) {
      if (idle) return 0;
    } else {
      // The program ends when every thread waits and none has anything to wait for: there are no
      // sockets, background jobs or messages in flight.
      // Quiet is set together with the check of the inbox, under the box lock: a message
      // that arrives later finds the thread quiet and wakes it (post).
      std::lock_guard<std::mutex> lock(me.box);
      if (!me.inbox.empty()) continue;
      std::lock_guard<std::mutex> count(gate);
      if (idle && !me.quiet) {
        me.quiet = true;
        quietCount++;
      }
      if (!finished && quietCount == (int)workers.size()) {
        finished = true;
        for (Worker *other : workers) {
          if (other != &me) nudge(*other);
        }
      }
      // A thread with something to wait for goes on waiting: a main that waits on
      // forever() (hang in lower) comes back here once the program was found finished.
      if (finished && idle) return 0;
    }
    fflush(stdout);
    std::vector<pollfd> watched;
    // The system skips number -1: this is how std/task.forever() waits.
    for (auto &one : me.waiting) watched.push_back({one.fd, (short)(one.writing ? POLLOUT : POLLIN), 0});
    bool piped = me.pipe[0] >= 0;
    if (piped) watched.push_back({me.pipe[0], POLLIN, 0});
    int limit = nearest < 0 ? -1 : (int)std::min<int64_t>(std::max<int64_t>(nearest - now, 0), 1 << 30);
    if (!me.woken.empty()) limit = 0;
    // Sleeping is set together with a last look at the inbox, under its lock: a message
    // posted after this look finds the thread sleeping and writes to the pipe.
    if (started) {
      std::lock_guard<std::mutex> lock(me.box);
      if (!me.inbox.empty()) continue;
      me.sleeping = true;
    }
    int polled = poll(watched.data(), (nfds_t)watched.size(), limit);
    if (started) {
      std::lock_guard<std::mutex> lock(me.box);
      me.sleeping = false;
    }
    if (polled <= 0) {
      me.turn = me.woken.size();
      continue;
    }
    // Every socket that is ready wakes its task now, in the order of waiting: one poll
    // serves all of them (before, each ready socket took a poll over all sockets).
    // An error and a close also wake: a read or write will show them right away.
    size_t kept = 0;
    for (size_t at = 0; at < me.waiting.size(); at++) {
      if (watched[at].revents != 0) me.woken.push_back(me.waiting[at]);
      else me.waiting[kept++] = me.waiting[at];
    }
    me.waiting.resize(kept);
    me.turn = me.woken.size();
    // Everything in the pipe is read at once: wake-ups (0) and finished jobs. Reading
    // one entry per poll let wake-ups pile up until the pipe was full and every thread
    // sending a message blocked in write.
    if (piped && watched.back().revents != 0) {
      int64_t ids[256];
      for (;;) {
        ssize_t got = read(me.pipe[0], ids, sizeof ids);
        if (got < 0 && errno == EINTR) continue;
        if (got <= 0) break;
        for (size_t at = 0; at < (size_t)got / sizeof ids[0]; at++) {
          if (ids[at] == 0) continue;
          me.unfinished--;
          Job *job = me.jobs[ids[at]];
          job->finished = true;
          if (job->future) me.resolved.push_back(job->future);
          job->future = 0;
        }
        if ((size_t)got < sizeof ids) break;
      }
    }
  }
}

// Closes a socket. Whoever waited on this socket wakes up: its read or accept will see an error.
static bool staleSocket(int64_t fd) {
  Worker &me = self();
  if (me.stale.empty()) return false;
  auto found = me.stale.find((int)fd);
  if (found == me.stale.end()) return false;
  if (--found->second == 0) me.stale.erase(found);
  return true;
}

void host_close(int64_t fd) {
  Worker &me = self();
  if (inBackground((int)fd)) background[fd] = false;
  // A task already woken for this socket but not yet run must also see the close.
  for (const Waiting &one : me.woken) {
    if (one.fd == (int)fd) me.stale[(int)fd]++;
  }
  for (size_t at = 0; at < me.waiting.size();) {
    if (me.waiting[at].fd == (int)fd) {
      me.stale[(int)fd]++;
      me.resolved.push_back(me.waiting[at].future);
      me.waiting.erase(me.waiting.begin() + (long)at);
    } else {
      at++;
    }
  }
  // shutdown first: a thread of another actor may wait on this socket in poll (a read
  // given up after a timeout stays registered). On macOS close could then wait for that
  // poll forever; after shutdown the socket reports its end at once, that poll returns,
  // and its task finds the socket closed. (A listening socket gives ENOTCONN: no harm.)
  shutdown((int)fd, SHUT_RDWR);
  close((int)fd);
  // Other threads waiting on this socket will see the close on the next poll.
  if (started) {
    for (Worker *other : workers) {
      if (other != &me) nudge(*other);
    }
  }
}

void lang_throw() { throw Panic(); }

void lang_overflow() {
  const char text[] = "panic: stack overflow (recursion too deep)";
  lastFailure = text + 7;
  puts(text);
  fflush(stdout);
  fprintf(stderr, "%s\n", text);
  throw Panic();
}
}

// Name prefix of the selected program (only with LANG_MANY).
static std::string programPrefix;

// The names of a program made by std/jit (M476), when the process was handed over to it.
static std::unordered_map<std::string, void *> *jitSymbols = nullptr;

static void *symbol(const std::string &name) {
  if (jitSymbols) {
    auto found = jitSymbols->find("lang_" + name);
    return found == jitSymbols->end() ? nullptr : found->second;
  }
  return dlsym(RTLD_DEFAULT, (programPrefix + "lang_" + name).c_str());
}
static void *traceSymbol(const char *name) { return symbol(name); }

// Message boundary (M26): a failure ends the current message, the task queue keeps running.
static int runMain() {
  auto mainFunc = (void (*)())symbol("main");
  if (!mainFunc) {
    fprintf(stderr, "the program has no main function\n");
    return 2;
  }
  bool pending = false;
  try {
    mainFunc();
  } catch (Panic &) {
    pending = true;
  }
  while (pending) {
    pending = false;
    if (!taskFail || taskRootDead() == 1 || taskFail() == 0) return 1;
    try {
      int32_t state = taskDrain();
      if (state == 1) return 1;
      if (state == 2) {
        printf("panic: task waits for a result that nobody will deliver anymore\n");
        return 1;
      }
    } catch (Panic &) {
      pending = true;
    }
  }
  return 0;
}

// A separate stack for handling a memory fault: the thread stack is full then.
static void *signalStack() {
  stack_t alt = {malloc(1 << 16), 1 << 16, 0};
  sigaltstack(&alt, nullptr);
  return alt.ss_sp;
}

// Worker thread: runs the messages of its actors until the program ends.
static void *work(void *raw) {
  void *spare = signalStack();
  thread()->worker = (Worker *)raw;
  for (;;) {
    try {
      taskDrain();
      // A thread that ends (the JIT's compiler threads do) gives its spare stack back.
      stack_t none = {nullptr, 0, SS_DISABLE};
      sigaltstack(&none, nullptr);
      free(spare);
      free(thread()->pending);
      thread()->pending = nullptr;
      thread()->pendingRoom = 0;
      return nullptr;
    } catch (Panic &) {
      // A failure outside a message has nobody to notify: it ends the program.
      if (taskFail() == 0) {
        fflush(stdout);
        restoreTerminal();
        _exit(1);
      }
    }
  }
}

struct Args {
  int argc;
  char **argv;
  int code;
};

static void programIsOver(int code);

#ifdef LANG_MANY
static void limitHeapFromHere();
#endif
static void *run(void *raw) {
  Args *args = (Args *)raw;
  signalStack();
#ifdef LANG_MANY
  const char *chosen = getenv("LANG_PROGRAM");
  programPrefix = chosen ? chosen : "";
  // A program chosen from the executable of all the tests (tools/run): its heap limit
  // from here, as a program of its own has it from the start. (The JIT sets it when it
  // becomes the program it made, past what its compiler holds: host_jit_become.)
  if (chosen) limitHeapFromHere();
  lang_init = (void (*)())symbol("init");
  if (!lang_init) {
    fprintf(stderr, "no program with prefix '%s' (LANG_PROGRAM variable)\n", programPrefix.c_str());
    args->code = 2;
    programIsOver(2);
    return nullptr;
  }
  lang_check = *(const int32_t *)symbol("check");
  lang_drops = (void (*const *)(Ref))symbol("drops");
#endif
  taskFail = (int32_t (*)())symbol("taskFail");
  taskRootDead = (int32_t (*)())symbol("taskRootDead");
  taskDrain = (int32_t (*)())symbol("taskDrain");
  taskEnqueue = (int32_t (*)(Ref))symbol("taskEnqueue");
  taskAttach = (int32_t (*)(Ref))symbol("taskAttach");
  shapes = (const int32_t *)symbol("shapes");
  shapeAt = (const int32_t *)symbol("shape_at");
  flagAt = (const int32_t *)symbol("flag_at");
  // Thread count: LANG_THREADS or as many as the processor has cores. Worker threads
  // start only at the first actor that goes to one of them.
  long count = (long)std::thread::hardware_concurrency();
  if (const char *text = getenv("LANG_THREADS")) count = atol(text);
  if (count < 1 || !taskEnqueue || !shapes) count = 1;
  if (count > 256) count = 256;
  for (long at = 0; at < count; at++) {
    Worker *one = new Worker();
    one->index = (int)at;
    workers.add(one);
  }
  shared = workers.size();
  thread()->worker = workers[0];
  try {
    lang_init();
    startEnd = heap + heapEnd.load();
    args->code = runMain();
  } catch (Panic &) {
    args->code = 1;
  }
  fflush(stdout);
  programIsOver(args->code);
  return nullptr;
}

// --- machine code made by the program (std/jit, M476) ---
//
// Code that std/jit writes does not unwind: a function that fails returns with x15 set,
// and its caller tests it. Where it meets C++ that unwinds, two shims turn one into the
// other: lang_jit_call calls a C function for the code and catches its failure, and
// lang_jit_raise, reached by a jump from the code's entry stubs once their frame is gone,
// throws on behalf of a function that failed, so that the runtime sees a failure come
// straight from its own call.

extern "C" int64_t host_jit_memory(int64_t size, int64_t exec) {
  int flags = MAP_PRIVATE | MAP_ANON;
#ifdef __APPLE__
  if (exec) flags |= MAP_JIT;
#endif
  void *at = mmap(nullptr, (size_t)size, PROT_READ | PROT_WRITE | (exec ? PROT_EXEC : 0), flags, -1, 0);
  return at == MAP_FAILED ? 0 : (int64_t)at;
}

// Operations over whole arrays of numbers (hostNumbers, M591): loops the compiler of this
// file turns into ones that take several numbers at a time. The result is a new array as
// long as a. Settings that do not fit the arrays change nothing outside them.
//   0  pictures: the colours of a through the 3 x 4 matrix in by (red, green, blue of the
//      new colour, each from red, green, blue and a number added); alpha stays
//   1  pictures: b over a; by: a's width, b's width, where b's corner goes (x, y), b's opacity
//   2  samples: a times by[0], rounded
//   3  samples: a plus b; the shorter one is silent after its end
typedef float Four __attribute__((ext_vector_type(4)));
typedef int32_t FourInts __attribute__((ext_vector_type(4)));
typedef int64_t FourLong __attribute__((ext_vector_type(4)));

// Four pixels, a number for each in every colour.
struct Pixels4 {
  Four red, green, blue, alpha;
};

static inline Pixels4 unpacked(const int64_t *from) {
  FourLong wide;
  memcpy(&wide, from, sizeof wide);
  FourInts p = __builtin_convertvector(wide, FourInts);
  auto part = [&](int shift) { return __builtin_convertvector((p >> shift) & 255, Four); };
  return {part(24), part(16), part(8), part(0)};
}

// Rounded and kept within 0 to 255; what is not a number is 0.
static inline FourInts byteOf(Four v) {
  Four low = __builtin_elementwise_max(v + 0.5f, (Four)0.0f);
  return __builtin_convertvector(__builtin_elementwise_min(low, (Four)255.0f), FourInts);
}

static inline FourLong packed(const Pixels4 &p) {
  FourInts all = (byteOf(p.red) << 24) | (byteOf(p.green) << 16) | (byteOf(p.blue) << 8) | byteOf(p.alpha);
  return __builtin_convertvector(all, FourLong) & 0xFFFFFFFFll;
}

// n numbers, four at a time; the last ones through a block of four, so that they are
// worked out in the same way. work(to, a, b) makes four of a and b.
template <class Work> static inline void byFour(int64_t *out, const int64_t *a, const int64_t *b, int64_t n, Work work) {
  int64_t i = 0;
  for (; i + 4 <= n; i += 4) work(out + i, a + i, b + i);
  if (i == n) return;
  int64_t to[4], as[4] = {}, bs[4] = {};
  memcpy(as, a + i, (size_t)(n - i) * 8);
  memcpy(bs, b + i, (size_t)(n - i) * 8);
  work(to, as, bs);
  memcpy(out + i, to, (size_t)(n - i) * 8);
}

static void recolor(int64_t *out, const int64_t *a, int64_t n, const double *by) {
  float m[12];
  for (int i = 0; i < 12; i++) m[i] = (float)by[i];
  byFour(out, a, a, n, [&](int64_t *to, const int64_t *from, const int64_t *) {
    Pixels4 p = unpacked(from);
    auto row = [&](int r) { return p.red * m[r] + p.green * m[r + 1] + p.blue * m[r + 2] + m[r + 3]; };
    FourLong made = packed({row(0), row(4), row(8), p.alpha});
    memcpy(to, &made, sizeof made);
  });
}

static void layOver(int64_t *out, const int64_t *b, int64_t width, int64_t height, int64_t wide, int64_t high, int64_t x, int64_t y, float opacity) {
  int64_t left = std::max<int64_t>(x, 0), right = std::min(x + wide, width);
  if (left >= right) return;
  for (int64_t row = std::max<int64_t>(y, 0); row < std::min(y + high, height); row++) {
    int64_t *to = out + row * width + left;
    byFour(to, to, b + (row - y) * wide + left - x, right - left, [&](int64_t *made, const int64_t *below, const int64_t *above) {
      Pixels4 under = unpacked(below), top = unpacked(above);
      Four cover = top.alpha * opacity, rest = under.alpha * (1.0f - cover / 255.0f), alpha = cover + rest;
      auto both = [&](Four t, Four u) { return (t * cover + u * rest) / alpha; };
      FourLong mixed = packed({both(top.red, under.red), both(top.green, under.green), both(top.blue, under.blue), alpha});
      // Nothing over nothing stays as it was.
      FourLong old, some = __builtin_convertvector(alpha > 0.0f, FourLong);
      memcpy(&old, below, sizeof old);
      mixed = (mixed & some) | (old & ~some);
      memcpy(made, &mixed, sizeof mixed);
    });
  }
}

// What a process has used (std/process usage, M617): the time its threads have run, in
// nanoseconds, and the memory that is its own, in bytes, as the system's Activity Monitor
// counts it. deep: with all it started that still runs. -1, -1: no such process, or not ours.
static void usedBy(int64_t pid, bool deep, int64_t *out) {
  out[0] = out[1] = -1;
#ifdef __APPLE__
  static mach_timebase_info_data_t base;
  if (base.denom == 0) mach_timebase_info(&base);
  std::vector<pid_t> all{pid <= 0 ? getpid() : (pid_t)pid};
  // Each one's children after it; a process has one parent, so none comes twice.
  for (size_t at = 0; deep && at < all.size() && all.size() < 4096; at++) {
    pid_t kids[512];
    int bytes = proc_listpids(PROC_PPID_ONLY, (uint32_t)all[at], kids, sizeof kids);
    for (int i = 0; i < bytes / (int)sizeof(pid_t); i++) if (kids[i] > 0) all.push_back(kids[i]);
  }
  for (size_t at = 0; at < all.size(); at++) {
    rusage_info_v2 used;
    if (proc_pid_rusage(all[at], RUSAGE_INFO_V2, (rusage_info_t *)&used) != 0) continue;
    if (out[0] < 0) out[0] = out[1] = 0;
    out[0] += (int64_t)((__uint128_t)(used.ri_user_time + used.ri_system_time) * base.numer / base.denom);
    out[1] += (int64_t)used.ri_phys_footprint;
  }
#else
  (void)pid;
  (void)deep;
#endif
}

extern "C" Ref host_numbers(int64_t what, Ref a, int64_t n, Ref b, int64_t m, Ref by, int64_t given) {
  Ref result = allocate((uint64_t)n * 8 + 16, true);
  word(result, 0) = 1;
  word(result, 4) = word(a, 4);
  word(result, 8) = (int32_t)n;
  word(result, 12) = 0;
  int64_t *out = (int64_t *)(result + 16);
  const int64_t *from = (const int64_t *)(a + 16), *other = (const int64_t *)(b + 16);
  const double *set = (const double *)(by + 16);
  if (what == 0 && given == 12) {
    recolor(out, from, n, set);
  } else if (what == 2 && given == 1) {
    double gain = set[0];
    // Larger than any sample, and small enough to be a whole number.
    for (int64_t i = 0; i < n; i++) out[i] = (int64_t)__builtin_fmax(-9e15, __builtin_fmin(9e15, __builtin_rint((double)from[i] * gain)));
  } else if (what == 4) {
    // Pairs of a process and whether its children count too; in their place, what they used.
    for (int64_t i = 0; i + 1 < n; i += 2) usedBy(from[i], from[i + 1] != 0, out + i);
    if (n % 2 == 1) out[n - 1] = -1;
  } else if (what == 3) {
    int64_t both = std::min(n, m);
    for (int64_t i = 0; i < both; i++) out[i] = (int64_t)((uint64_t)from[i] + (uint64_t)other[i]);
    memcpy(out + both, from + both, (uint64_t)(n - both) * 8);
  } else {
    memcpy(out, from, (uint64_t)n * 8);
    const double far = 1e9;
    if (what == 1 && given == 5 && set[0] >= 1 && set[1] >= 1 && set[0] < far && set[1] < far && set[2] > -far && set[2] < far && set[3] > -far && set[3] < far && set[4] >= 0 && set[4] <= 1) {
      int64_t width = (int64_t)set[0], wide = (int64_t)set[1];
      layOver(out, other, width, n / width, wide, m / wide, (int64_t)set[2], (int64_t)set[3], (float)set[4]);
    }
  }
  return result;
}

// Fourier transforms (hostFloats, M592) of sizes that are powers of two; std/fft makes the
// other sizes of them. Unscaled, with e to the minus i.

// cos and sin of the parts of a full turn, n of them.
struct Turns {
  std::vector<double> cos, sin;
  explicit Turns(size_t n) : cos(n), sin(n) {
    for (size_t i = 0; i < n; i++) {
      double angle = 2 * M_PI * (double)i / (double)n;
      cos[i] = std::cos(angle);
      sin[i] = std::sin(angle);
    }
  }
};

// Those of sizes in common use are kept.
static std::shared_ptr<const Turns> turnsOf(size_t n) {
  static std::mutex lock;
  static std::map<size_t, std::shared_ptr<const Turns>> kept;
  if (n > 1 << 16) return std::make_shared<Turns>(n);
  std::lock_guard<std::mutex> hold(lock);
  auto &one = kept[n];
  if (!one) one = std::make_shared<Turns>(n);
  return one;
}

// One step of the transform, four parts into one (Stockham: the order comes out right).
// The inner loop does `stride` numbers beside each other, several at a time.
static void quarter(size_t n, size_t stride, const double *__restrict xr, const double *__restrict xi, double *__restrict yr, double *__restrict yi, const Turns &turns, size_t each) {
  size_t m = n / 4;
  for (size_t p = 0; p < m; p++) {
    size_t t = p * stride * each;
    double c1 = turns.cos[t], s1 = -turns.sin[t], c2 = turns.cos[2 * t], s2 = -turns.sin[2 * t], c3 = turns.cos[3 * t], s3 = -turns.sin[3 * t];
    const double *ar = xr + stride * p, *ai = xi + stride * p;
    double *br = yr + stride * 4 * p, *bi = yi + stride * 4 * p;
    size_t one = stride * m, to = stride;
#pragma clang loop vectorize(assume_safety)
    for (size_t q = 0; q < stride; q++) {
      double r0 = ar[q], r1 = ar[q + one], r2 = ar[q + 2 * one], r3 = ar[q + 3 * one];
      double i0 = ai[q], i1 = ai[q + one], i2 = ai[q + 2 * one], i3 = ai[q + 3 * one];
      double evenR = r0 + r2, evenI = i0 + i2, offR = r0 - r2, offI = i0 - i2;
      double oddR = r1 + r3, oddI = i1 + i3, turnR = i3 - i1, turnI = r1 - r3;
      double ur = offR - turnR, ui = offI - turnI, vr = evenR - oddR, vi = evenI - oddI, wr = offR + turnR, wi = offI + turnI;
      br[q] = evenR + oddR;
      bi[q] = evenI + oddI;
      br[q + to] = ur * c1 - ui * s1;
      bi[q + to] = ur * s1 + ui * c1;
      br[q + 2 * to] = vr * c2 - vi * s2;
      bi[q + 2 * to] = vr * s2 + vi * c2;
      br[q + 3 * to] = wr * c3 - wi * s3;
      bi[q + 3 * to] = wr * s3 + wi * c3;
    }
  }
}

// Of n numbers in re and im, in place; turns has n * each parts.
static void transform(size_t n, double *re, double *im, const Turns &turns, size_t each) {
  std::vector<double> room(2 * n);
  double *xr = re, *xi = im, *yr = room.data(), *yi = yr + n;
  size_t left = n, stride = 1;
  for (; left >= 4; left /= 4, stride *= 4) {
    quarter(left, stride, xr, xi, yr, yi, turns, each);
    std::swap(xr, yr);
    std::swap(xi, yi);
  }
  if (left == 2) {
    for (size_t q = 0; q < stride; q++) {
      yr[q] = xr[q] + xr[q + stride];
      yi[q] = xi[q] + xi[q + stride];
      yr[q + stride] = xr[q] - xr[q + stride];
      yi[q + stride] = xi[q] - xi[q + stride];
    }
    std::swap(xr, yr);
    std::swap(xi, yi);
  }
  if (xr != re) {
    memcpy(re, xr, n * sizeof(double));
    memcpy(im, xi, n * sizeof(double));
  }
}

// Of n real samples, through one of half the size: n / 2 + 1 numbers in re and im.
static void transformReal(size_t n, const double *samples, double *re, double *im, const Turns &turns) {
  size_t half = n / 2;
  for (size_t i = 0; i < half; i++) {
    re[i] = samples[2 * i];
    im[i] = samples[2 * i + 1];
  }
  transform(half, re, im, turns, 2);
  re[half] = re[0];
  im[half] = im[0];
  for (size_t k = 0; k <= half / 2; k++) {
    size_t l = half - k;
    double ar = re[k], ai = im[k], br = re[l], bi = -im[l];
    double evenR = (ar + br) / 2, evenI = (ai + bi) / 2, oddR = (ai - bi) / 2, oddI = (br - ar) / 2;
    double c = turns.cos[k], s = -turns.sin[k];
    double r = oddR * c - oddI * s, i = oddR * s + oddI * c;
    re[k] = evenR + r;
    im[k] = evenI + i;
    re[l] = evenR - r;
    im[l] = i - evenI;
  }
}

// Operations by number; a size that is not a power of two (from 2 on) gives an empty array.
//   0  the transform of the complex numbers a + bi: the real parts, then the others
//   1  the transform of the samples a: n / 2 + 1 real parts, then the others
//   2  how strong each frequency of 1 is, under a Hann window: a wave's own height
extern "C" Ref host_floats(int64_t what, Ref a, int64_t size, Ref b, int64_t other, Ref, int64_t) {
  size_t n = (size_t)size, half = n / 2;
  bool fits = size >= 2 && (n & (n - 1)) == 0 && (what != 0 || other == size);
  int32_t count = !fits ? 0 : what == 0 ? (int32_t)(2 * n) : what == 1 ? (int32_t)(n + 2) : (int32_t)(half + 1);
  Ref result = allocate((uint64_t)(uint32_t)count * 8 + 16, true);
  word(result, 0) = 1;
  word(result, 4) = word(a, 4);
  word(result, 8) = count;
  word(result, 12) = 0;
  if (!fits) return result;
  const double *from = (const double *)(a + 16);
  double *out = (double *)(result + 16);
  auto turns = turnsOf(n);
  if (what == 0) {
    memcpy(out, from, n * 8);
    memcpy(out + n, b + 16, n * 8);
    transform(n, out, out + n, *turns, 1);
  } else if (what == 1) {
    transformReal(n, from, out, out + half + 1, *turns);
  } else {
    std::vector<double> room(2 * n + 2);
    double *re = room.data() + n, *im = re + half + 1;
    for (size_t i = 0; i < n; i++) room[i] = from[i] * (0.5 - 0.5 * turns->cos[i]);
    transformReal(n, room.data(), re, im, *turns);
    // The window halves what it lets through; a wave is in two places but for the ends.
    for (size_t k = 0; k <= half; k++) out[k] = std::sqrt(re[k] * re[k] + im[k] * im[k]) * (k == 0 || k == half ? 2.0 : 4.0) / (double)n;
  }
  return result;
}

extern "C" int64_t host_jit_write(Ref data, int64_t at) {
  int32_t size = lengthOf(data);
#ifdef __APPLE__
  pthread_jit_write_protect_np(0);
#endif
  memcpy((void *)at, data + 16, (size_t)size);
#ifdef __APPLE__
  pthread_jit_write_protect_np(1);
  sys_icache_invalidate((void *)at, (size_t)size);
#endif
  return 0;
}

extern "C" int64_t host_jit_symbol(Ref name) { return (int64_t)dlsym(RTLD_DEFAULT, textOf(name).c_str()); }

extern "C" int64_t host_jit_call(int64_t at, int64_t arg) { return ((int64_t (*)(int64_t))at)(arg); }

extern "C" void lang_jit_raise() { throw Panic(); }

// Runtime functions code made by std/jit calls often, called directly rather than through
// lang_jit_call (M521): each returns its result in x0 and 1 in x1 when it failed (a
// 16-byte struct comes back in x0 and x1), which the caller takes as its own failure.
// A try costs nothing until something is thrown; the shim's cost was moving every register
// through memory.
struct JitChecked {
  uint64_t value;
  uint64_t failed;
};
#define LANG_CHECKED_VOID(name, params, args) \
  extern "C" JitChecked name##_checked params { \
    try { name args; return {0, 0}; } catch (Panic &) { return {0, 1}; } \
  }
#define LANG_CHECKED(name, params, args) \
  extern "C" JitChecked name##_checked params { \
    try { return {(uint64_t)name args, 0}; } catch (Panic &) { return {0, 1}; } \
  }
LANG_CHECKED_VOID(lang_drop, (Ref at), (at))
LANG_CHECKED_VOID(lang_dealloc, (Ref at, int64_t size), (at, size))
LANG_CHECKED_VOID(lang_copy, (Ref to, int32_t i, Ref from, int32_t j, int32_t count, int32_t size), (to, i, from, j, count, size))
LANG_CHECKED_VOID(lang_copy_refs, (Ref to, int32_t i, Ref from, int32_t j, int32_t count, int32_t size), (to, i, from, j, count, size))
LANG_CHECKED(lang_array, (int32_t count, int32_t size, int32_t type), (count, size, type))
LANG_CHECKED(host_copied, (Ref object, int64_t n), (object, n))

#if defined(__aarch64__)
// io: x0..x7 (bytes 0-63), d0..d7 (64-127), x8 (128), the size of the arguments on the
// stack (136, a multiple of 8) and them (from 144), as the callee expects them at sp
// (jit/arm64/abi, M478); after the call x0..x7 and d0..d7 in their places.
extern "C" void lang_jit_ffi(void *fn, uint64_t *io);
asm(R"(
  .text
  .p2align 2
  .globl _lang_jit_ffi
_lang_jit_ffi:
  .cfi_startproc
  stp x29, x30, [sp, #-32]!
  .cfi_def_cfa_offset 32
  .cfi_offset w30, -24
  .cfi_offset w29, -32
  mov x29, sp
  .cfi_def_cfa w29, 32
  str x19, [sp, #16]
  .cfi_offset w19, -16
  mov x19, x1
  mov x16, x0
  ldr x9, [x19, #136]
  add x10, x9, #15
  and x10, x10, #-16
  sub sp, sp, x10
  mov x10, #0
  add x12, x19, #144
1:
  cmp x10, x9
  b.ge 2f
  ldr x11, [x12, x10]
  str x11, [sp, x10]
  add x10, x10, #8
  b 1b
2:
  ldp d0, d1, [x19, #64]
  ldp d2, d3, [x19, #80]
  ldp d4, d5, [x19, #96]
  ldp d6, d7, [x19, #112]
  ldr x8, [x19, #128]
  ldp x0, x1, [x19]
  ldp x2, x3, [x19, #16]
  ldp x4, x5, [x19, #32]
  ldp x6, x7, [x19, #48]
  blr x16
  stp x0, x1, [x19]
  stp x2, x3, [x19, #16]
  stp x4, x5, [x19, #32]
  stp x6, x7, [x19, #48]
  stp d0, d1, [x19, #64]
  stp d2, d3, [x19, #80]
  stp d4, d5, [x19, #96]
  stp d6, d7, [x19, #112]
  mov sp, x29
  ldr x19, [sp, #16]
  ldp x29, x30, [sp], #32
  ret
  .cfi_endproc
)");

// 1 when the C function failed.
extern "C" int64_t lang_jit_call(void *fn, uint64_t *io) {
  try {
    lang_jit_ffi(fn, io);
    return 0;
  } catch (Panic &) {
    return 1;
  }
}
#endif

// The process handed over to a program std/jit made: names (one a line) and their
// addresses (8 bytes each) take the place of the program's own, and it starts as the
// program of this process does. A line that starts with \x01 is not a name but an
// argument of the program (its addresses are not counted). It does not return.
#ifdef LANG_MANY
// What the runtime calls in the program, looked up again in the program's table.
static void bindRuntime() {
  lang_init = (void (*)())symbol("init");
  lang_check = *(const int32_t *)symbol("check");
  lang_drops = (void (*const *)(Ref))symbol("drops");
  taskFail = (int32_t (*)())symbol("taskFail");
  taskRootDead = (int32_t (*)())symbol("taskRootDead");
  taskDrain = (int32_t (*)())symbol("taskDrain");
  taskEnqueue = (int32_t (*)(Ref))symbol("taskEnqueue");
  taskAttach = (int32_t (*)(Ref))symbol("taskAttach");
  shapes = (const int32_t *)symbol("shapes");
  shapeAt = (const int32_t *)symbol("shape_at");
  flagAt = (const int32_t *)symbol("flag_at");
}

#endif

#ifdef LANG_MANY
// With LANG_MANY the process first compiles (std/jit) and then runs what it made: the
// limit of LANG_HEAP_MB is the program's, counted from what the compiler holds when the
// program starts.
static void limitHeapFromHere() {
  if (const char *text = getenv("LANG_HEAP_MB")) {
    uint64_t wanted = (uint64_t)atoll(text) << 20;
    uint64_t used = heapEnd.load();
    if (wanted >= (16u << 20) && used + wanted < heapSize) {
      heapLimit = used + wanted;
      heapBase = used;
    }
  }
}
#endif

#ifdef LANG_MANY
// Nobody reads the compiler's values once the program it made starts, and they are hundreds
// of megabytes: their pages go back to the system, and read as zeros from now on (M590).
// Blocks on the free lists stay good: a block's link to the next one, zeroed, ends the list.
static void dropCompilerHeap() {
  uint64_t page = (uint64_t)sysconf(_SC_PAGESIZE);
  uint64_t used = heapEnd.load() & ~(page - 1);
  if (used) mmap(heap, used, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON | MAP_NORESERVE | MAP_FIXED, -1, 0);
#if defined(__APPLE__)
  malloc_zone_pressure_relief(nullptr, 0);
#endif
}

// Before the program it made takes over, the compiler's own threads must be done: a
// worker still finishing its last message, or a message it posted here (an Ack releases
// a value), would drop the compiler's objects through the program's drop table, by the
// compiler's type numbers: a call to nothing, or to the wrong drop, now and then under
// load (M532). So: until every other thread is quiet with an empty inbox, take this
// thread's messages with the compiler's bindings still in place.
static void compilerThreadsDone() {
  if (!started) return;
  Worker &me = *thread()->worker;
  for (int round = 0; round < 20000; round++) {
    bool calm = true;
    for (Worker *other : workers) {
      if (other == &me) continue;
      std::lock_guard<std::mutex> lock(other->box);
      if (!other->quiet || !other->inbox.empty()) calm = false;
    }
    std::deque<Message> got;
    {
      std::lock_guard<std::mutex> lock(me.box);
      got.swap(me.inbox);
      me.nudged = false;
    }
    for (const Message &one : got) receive(me, one);
    if (calm && got.empty()) return;
    usleep(500);
  }
  fprintf(stderr, "jit: the compiler's threads did not finish; the program starts anyway\n");
}
#endif

extern "C" int64_t host_jit_become(Ref names, Ref addresses) {
#ifdef LANG_MANY
  compilerThreadsDone();
  limitHeapFromHere();
  auto *table = new std::unordered_map<std::string, void *>();
  auto *args = new std::vector<char *>{programArgc > 0 ? programArgv[0] : (char *)"jit"};
  std::string all = textOf(names);
  size_t from = 0;
  int index = 0;
  while (from < all.size()) {
    size_t end = all.find('\n', from);
    if (end == std::string::npos) end = all.size();
    std::string line = all.substr(from, end - from);
    if (!line.empty() && line[0] == '\x01') {
      args->push_back(strdup(line.c_str() + 1));
    } else {
      uint64_t address;
      memcpy(&address, addresses + 16 + 8 * index, 8);
      (*table)[line] = (void *)address;
      index++;
    }
    from = end + 1;
  }
  std::string().swap(all);
  dropCompilerHeap();
  args->push_back(nullptr);
  programArgc = (int)args->size() - 1;
  programArgv = args->data();
  jitSymbols = table;
  // The program starts now: its module constants are computed in its init.
  startEnd = nullptr;
  programPrefix = "";
  bindRuntime();
  enterSandbox();
  int code = 1;
  try {
    lang_init();
    startEnd = heap + heapEnd.load();
    code = runMain();
  } catch (Panic &) {
    code = 1;
  }
  fflush(stdout);
  programIsOver(code);
  restoreTerminal();
  _exit(code);
#else
  return -1;
#endif
}

// --- a window (std/window) ---
//
// The program runs on its own thread, so the process's first thread is free, and the
// system's window library wants exactly that one. When the program opens a window, the
// first thread stops waiting for the program to end and serves the window instead:
// it takes events from the system, turns keys, the mouse and size changes into numbers
// in a queue, and does what the program asks for (a picture, a title) between events.
// The program reads the queue through jobs that end when there is an event.
//
// On macOS the library is AppKit, loaded when the first window is opened (dlopen) and
// used through the Objective-C runtime's C functions, so programs are built and linked
// as before. Elsewhere there is no window yet: opening one answers 0.
//
// An event as a number: its kind in bits 56 and up, then
//   1 key:      a character's code in bits 0-20 or a named key in bits 21-28;
//               bit 32 shift, 33 ctrl, 34 alt, 35 command
//   2 pressed, 3 released (mouse): x in bits 0-15, y in 16-31, the button in 48-49
//   4 scrolled: x, y as above; down in bits 32-43 and right in 44-55, in pixels + 2048
//   5 resized:  width in bits 0-15, height in 16-31
//   6 closed
//   7 moved (mouse): x, y as above
//   8 the mouse left the picture, no button held
static std::mutex windowLock;
static std::condition_variable windowChange;
static std::deque<int64_t> windowEvents;
static bool windowWanted = false;     // the program asked for a window: the first thread takes over
static bool windowAnswered = false;   // the first thread has opened it, or could not
static bool windowOpen = false;
static bool programEnded = false;
static std::atomic<int> windowPointer{0};   // the pointer's shape over the picture
static std::string windowTitle;
static int windowWidth = 0, windowHeight = 0;
static int windowScale = 1;               // device pixels a point (M468)

static void windowEvent(int64_t event) {
  std::lock_guard<std::mutex> lock(windowLock);
  // A scroll that follows a scroll is added to it: the program sees one.
  if ((event >> 56) == 4 && !windowEvents.empty() && (windowEvents.back() >> 56) == 4) {
    int64_t before = windowEvents.back();
    int64_t down = ((before >> 32) & 4095) + ((event >> 32) & 4095) - 2048;
    int64_t right = ((before >> 44) & 4095) + ((event >> 44) & 4095) - 2048;
    down = down < 0 ? 0 : down > 4095 ? 4095 : down;
    right = right < 0 ? 0 : right > 4095 ? 4095 : right;
    windowEvents.back() = (4LL << 56) | (right << 44) | (down << 32) | (event & 0xFFFFFFFF);
  } else if ((event >> 56) == 7 && !windowEvents.empty() && (windowEvents.back() >> 56) == 7) {
    // Of moves that follow each other only the last place matters.
    windowEvents.back() = event;
  } else if ((event >> 56) == 14 && !windowEvents.empty() && (windowEvents.back() >> 56) == 14) {
    windowEvents.back() = event;
  } else if ((event >> 56) == 12 && !windowEvents.empty() && (windowEvents.back() >> 56) == 12) {
    // How far the captured mouse went is added up.
    auto far = [](int64_t a, int64_t b) { return std::min<int64_t>((1 << 28) - 1, std::max<int64_t>(0, (a & 0xFFFFFFF) + (b & 0xFFFFFFF) - (1 << 27))); };
    int64_t before = windowEvents.back();
    windowEvents.back() = (12LL << 56) | (far(before >> 28, event >> 28) << 28) | far(before, event);
  } else {
    windowEvents.push_back(event);
  }
  windowChange.notify_all();
}

#ifdef __APPLE__
struct MacRect {
  double x, y, width, height;
};
struct MacPoint {
  double x, y;
};
typedef void *Id;
static Id (*objcClass)(const char *) = nullptr;
static void *(*objcSelector)(const char *) = nullptr;
static void *objcSend = nullptr;
static Id macApp = nullptr, macWindow = nullptr, macView = nullptr, macPaper = nullptr, macLayer = nullptr, macArea = nullptr;
static bool macMouseOver = false;     // the program was told of the mouse over the picture

static void *sel(const char *name) { return objcSelector(name); }
template <typename R, typename... A> static R send(Id to, const char *name, A... args) {
  return ((R (*)(Id, void *, A...))objcSend)(to, sel(name), args...);
}
static Id macText(const std::string &text) { return send<Id, const char *>(objcClass("NSString"), "stringWithUTF8String:", text.c_str()); }
static Id macConstant(const char *name) {
  Id *found = (Id *)dlsym(RTLD_DEFAULT, name);
  return found ? *found : nullptr;
}

// Quit from the Dock, a shutdown or an update ask the app itself. Left alone it would end the
// process at once; the program is told as when its window is closed, and ends by itself. One
// still here after 2 s stays, as after its close button.
static long macShouldQuit(Id, void *, Id) {
  windowEvent(6LL << 56);
  usleep(2000000);
  return 0;
}

// The system says that the window came into sight or is wholly out of it.
static void macSight(Id, void *, Id) {
  if (macWindow) windowEvent((9LL << 56) | ((send<unsigned long>(macWindow, "occlusionState") >> 1) & 1));
}

// --- keys held, the captured mouse and the display's clock (M608) ---

static std::atomic<bool> windowStrokes{false};     // the program wants to know when keys go down and up
static std::atomic<bool> windowCaptured{false};    // the mouse stays where it is and only its moves are told
static std::atomic<bool> windowHasKeys{false};
static std::atomic<bool> windowTick{false};        // the program waits for the display's next picture

// A key's number in the USB standard, by the Mac's; 0: none.
static int64_t macUsage(int code) {
  static const unsigned char usage[128] = {
    4, 22, 7, 9, 11, 10, 29, 27, 6, 25, 100, 5, 20, 26, 8, 21,
    28, 23, 30, 31, 32, 33, 35, 34, 46, 38, 36, 45, 37, 39, 48, 18,
    24, 47, 12, 19, 40, 15, 13, 52, 14, 51, 49, 54, 56, 17, 16, 55,
    43, 44, 53, 42, 0, 41, 231, 227, 225, 57, 226, 224, 229, 230, 228, 0,
    0, 99, 0, 85, 0, 87, 0, 83, 0, 0, 0, 84, 88, 0, 86, 0,
    0, 103, 98, 89, 90, 91, 92, 93, 94, 95, 0, 96, 97, 0, 0, 0,
    62, 63, 64, 60, 65, 66, 0, 68, 0, 0, 0, 0, 0, 67, 0, 69,
    0, 0, 73, 74, 75, 76, 61, 77, 59, 78, 58, 80, 79, 81, 82, 0};
  return code >= 0 && code < 128 ? usage[code] : 0;
}

static void macCapture(void *on) {
  static bool now = false;
  bool wanted = on != nullptr;
  if (now == wanted) return;
  now = wanted;
  if (auto tie = (int (*)(unsigned))dlsym(RTLD_DEFAULT, "CGAssociateMouseAndMouseCursorPosition")) tie(wanted ? 0 : 1);
  send<void>(objcClass("NSCursor"), wanted ? "hide" : "unhide");
}

static void macFree() {
  if (!windowCaptured.exchange(false)) return;
  macCapture(nullptr);
  windowEvent(13LL << 56);
}

// The keys come to the window, or go to another.
static void macKeysTurn(Id, void *, Id) {
  if (!macWindow) return;
  windowHasKeys = send<bool>(macWindow, "isKeyWindow");
  if (windowHasKeys) return;
  macFree();
  if (windowStrokes) windowEvent(11LL << 56);
}

// The display is about to show a picture. Nobody waited for the last few: the clock rests.
static Id macClock = nullptr;
static void macTick(Id, void *, Id clock) {
  static int idle = 0;
  if (windowTick.exchange(false)) {
    idle = 0;
    windowEvent((14LL << 56) | ((int64_t)(send<double>(clock, "targetTimestamp") * 1e6) & 0xFFFFFFFFFFFFFFLL));
  } else if (++idle > 5) {
    idle = 0;
    send<void, bool>(clock, "setPaused:", true);
  }
}

static Id macHears = nullptr;
static void macClockOn(void *) {
  if (!macClock) {
    macClock = send<Id, Id, void *>(macView, "displayLinkWithTarget:selector:", macHears, sel("tick:"));
    if (!macClock) return;
    send<void>(macClock, "retain");
    send<void, Id, Id>(macClock, "addToRunLoop:forMode:", send<Id>(objcClass("NSRunLoop"), "mainRunLoop"), macConstant("NSRunLoopCommonModes"));
  }
  if (send<bool>(macClock, "isPaused")) send<void, bool>(macClock, "setPaused:", false);
}

static void macHearQuit(void *objc) {
  Id (*allocate)(Id, const char *, size_t) = (Id (*)(Id, const char *, size_t))dlsym(objc, "objc_allocateClassPair");
  bool (*addMethod)(Id, void *, void *, const char *) = (bool (*)(Id, void *, void *, const char *))dlsym(objc, "class_addMethod");
  void (*enroll)(Id) = (void (*)(Id))dlsym(objc, "objc_registerClassPair");
  if (!allocate || !addMethod || !enroll) return;
  Id kind = allocate(objcClass("NSObject"), "LangAppDelegate", 0);
  if (!kind) return;
  addMethod(kind, sel("applicationShouldTerminate:"), (void *)macShouldQuit, "q@:@");
  addMethod(kind, sel("sight:"), (void *)macSight, "v@:@");
  addMethod(kind, sel("keys:"), (void *)macKeysTurn, "v@:@");
  addMethod(kind, sel("tick:"), (void *)macTick, "v@:@");
  enroll(kind);
  Id hears = send<Id>(send<Id>(kind, "alloc"), "init");
  send<void, Id>(macApp, "setDelegate:", hears);
  if (Id sight = macConstant("NSWindowDidChangeOcclusionStateNotification"))
    send<void, Id, void *, Id, Id>(send<Id>(objcClass("NSNotificationCenter"), "defaultCenter"), "addObserver:selector:name:object:", hears, sel("sight:"), sight, (Id) nullptr);
  for (const char *turn : {"NSWindowDidBecomeKeyNotification", "NSWindowDidResignKeyNotification"})
    if (Id name = macConstant(turn)) send<void, Id, void *, Id, Id>(send<Id>(objcClass("NSNotificationCenter"), "defaultCenter"), "addObserver:selector:name:object:", hears, sel("keys:"), name, (Id) nullptr);
  macHears = hears;
}

// A layer that is a new picture or in a new place at once, without the system's own glide.
static void macStill(Id layer) {
  Id none = send<Id>(objcClass("NSNull"), "null");
  Id still = send<Id>(objcClass("NSMutableDictionary"), "dictionary");
  for (const char *what : {"contents", "bounds", "position", "hidden", "sublayers", "contentsScale"}) send<void, Id, Id>(still, "setObject:forKey:", none, macText(what));
  send<void, Id>(layer, "setActions:", still);
}

// The system's objects, of this framework and what it brings with it.
static void *macObjects(const char *framework) {
  void *objc = dlopen("/usr/lib/libobjc.A.dylib", RTLD_LAZY | RTLD_GLOBAL);
  if (!objc || !dlopen(framework, RTLD_LAZY | RTLD_GLOBAL)) return nullptr;
  objcClass = (Id (*)(const char *))dlsym(objc, "objc_getClass");
  objcSelector = (void *(*)(const char *))dlsym(objc, "sel_registerName");
  objcSend = dlsym(objc, "objc_msgSend");
  return objcClass && objcSelector && objcSend ? objc : nullptr;
}

static bool macOpen() {
  void *objc = macObjects("/System/Library/Frameworks/AppKit.framework/AppKit");
  if (!objc) return false;
  macApp = send<Id>(objcClass("NSApplication"), "sharedApplication");
  if (!macApp) return false;
  send<bool, long>(macApp, "setActivationPolicy:", 0L);
  macHearQuit(objc);
  send<void>(macApp, "finishLaunching");
  MacRect frame = {0, 0, (double)windowWidth, (double)windowHeight};
  Id made = send<Id>(objcClass("NSWindow"), "alloc");
  // Titled, closable, miniaturizable, resizable; buffered.
  macWindow = send<Id, MacRect, unsigned long, unsigned long, bool>(made, "initWithContentRect:styleMask:backing:defer:", frame, 15UL, 2UL, false);
  if (!macWindow) return false;
  send<void, bool>(macWindow, "setReleasedWhenClosed:", false);
  send<void, Id>(macWindow, "setTitle:", macText(windowTitle));
  send<void>(macWindow, "center");
  macView = send<Id>(macWindow, "contentView");
  send<void, bool>(macView, "setWantsLayer:", true);
  // The window's picture has a layer of its own, so that there is a place under it (scenes).
  macPaper = send<Id>(macView, "layer");
  macLayer = send<Id>(objcClass("CALayer"), "layer");
  if (!macPaper || !macLayer) return false;
  send<void, MacRect>(macLayer, "setFrame:", send<MacRect>(macPaper, "bounds"));
  send<void, unsigned>(macLayer, "setAutoresizingMask:", 18U);
  macStill(macLayer);
  send<void, Id>(macPaper, "addSublayer:", macLayer);
  // The picture keeps its size and its top left corner when the window's size changes,
  // and a pixel stays a square of whole screen pixels.
  if (Id gravity = macConstant("kCAGravityTopLeft")) send<void, Id>(macLayer, "setContentsGravity:", gravity);
  if (Id nearest = macConstant("kCAFilterNearest")) send<void, Id>(macLayer, "setMagnificationFilter:", nearest);
  send<void, bool>(macWindow, "setAcceptsMouseMovedEvents:", true);
  // Says when the mouse leaves the view, however fast and wherever to (moves come only from
  // over the window): entered and exited, always, all of the view whatever its size.
  macArea = send<Id, MacRect, unsigned long, Id, Id>(send<Id>(objcClass("NSTrackingArea"), "alloc"), "initWithRect:options:owner:userInfo:", MacRect{0, 0, 0, 0}, 0x281UL, macView, (Id) nullptr);
  if (macArea) send<void, Id>(macView, "addTrackingArea:", macArea);
  // The pointer's shape is the program's (macPointer), not the window's own areas'.
  send<void>(macWindow, "disableCursorRects");
  send<void, Id>(macWindow, "makeKeyAndOrderFront:", (Id) nullptr);
  send<void, bool>(macApp, "activateIgnoringOtherApps:", true);
  // Device pixels for one point of the screen: 2 on a Retina display (M468).
  windowScale = (int)send<double>(macWindow, "backingScaleFactor");
  if (windowScale < 1) windowScale = 1;
  return true;
}

static MacRect macContent() {
#if defined(__x86_64__)
  MacRect out;
  void *stret = dlsym(RTLD_DEFAULT, "objc_msgSend_stret");
  ((void (*)(MacRect *, Id, void *))stret)(&out, macView, sel("frame"));
  return out;
#else
  return send<MacRect>(macView, "frame");
#endif
}

// Named keys by the key's number on the keyboard: 1 Enter, 2 Tab, 3 Backspace, 4 Esc,
// 5 Up, 6 Down, 7 Left, 8 Right, 9 Home, 10 End, 11 PageUp, 12 PageDown, 13 Insert,
// 14 Delete, 20 + n: F n.
static int macNamedKey(int code) {
  switch (code) {
    case 36: case 76: return 1;
    case 48: return 2;
    case 51: return 3;
    case 53: return 4;
    case 126: return 5;
    case 125: return 6;
    case 123: return 7;
    case 124: return 8;
    case 115: return 9;
    case 119: return 10;
    case 116: return 11;
    case 121: return 12;
    case 114: return 13;
    case 117: return 14;
    case 122: return 21; case 120: return 22; case 99: return 23; case 118: return 24;
    case 96: return 25; case 97: return 26; case 98: return 27; case 100: return 28;
    case 101: return 29; case 109: return 30; case 103: return 31; case 111: return 32;
  }
  return 0;
}

// What the key says and what is held with it, in the low bits of an event; -1: it says nothing.
static int64_t macKeyWord(Id event) {
  unsigned long flags = send<unsigned long>(event, "modifierFlags");
  int64_t shift = (flags >> 17) & 1, ctrl = (flags >> 18) & 1, alt = (flags >> 19) & 1, command = (flags >> 20) & 1;
  int named = macNamedKey((int)send<unsigned short>(event, "keyCode"));
  int64_t code = 0;
  if (!named) {
    // With Option alone the character it makes (ą on a Polish keyboard) is what was typed.
    bool composed = alt && !ctrl && !command;
    Id text = send<Id>(event, composed ? "characters" : "charactersIgnoringModifiers");
    if (!text || send<unsigned long>(text, "length") == 0) return -1;
    code = send<unsigned short, unsigned long>(text, "characterAtIndex:", 0UL);
    if (code >= 0xD800 && code < 0xE000) return -1;
    if (composed) {
      Id plain = send<Id>(event, "charactersIgnoringModifiers");
      if (plain && send<unsigned long>(plain, "length") > 0 && send<unsigned short, unsigned long>(plain, "characterAtIndex:", 0UL) != code) alt = 0;
    }
  }
  return (command << 35) | (alt << 34) | (ctrl << 33) | (shift << 32) | ((int64_t)named << 21) | code;
}

static void macKey(Id event) {
  int64_t word = macKeyWord(event);
  if (word >= 0) windowEvent((1LL << 56) | word);
}

// A key went down or up: type 10, 11, or 12 for those that go with others (Shift).
static void macStroke(Id event, unsigned long type) {
  int code = (int)send<unsigned short>(event, "keyCode");
  int64_t usage = macUsage(code), word = 0;
  bool down = type == 10;
  if (!usage) return;
  if (type == 12) {
    // Which of the two of a kind is down: in the flags' low bits, by the USB numbers' order.
    static const unsigned long bits[] = {0x1, 0x2, 0x20, 0x8, 0x2000, 0x4, 0x40, 0x10};
    if (usage < 224) return;
    unsigned long flags = send<unsigned long>(event, "modifierFlags");
    down = (flags & bits[usage - 224]) != 0;
    word = (int64_t)((((flags >> 20) & 1) << 35) | (((flags >> 19) & 1) << 34) | (((flags >> 18) & 1) << 33) | (((flags >> 17) & 1) << 32));
  } else {
    if (down && send<bool>(event, "isARepeat")) return;
    word = std::max<int64_t>(0, macKeyWord(event));
  }
  windowEvent((10LL << 56) | ((int64_t)down << 44) | (usage << 36) | word);
}

// The mouse's place in the picture, or false when it is not over it.
static bool macPlace(Id event, int64_t &x, int64_t &y) {
  if (send<Id>(event, "window") != macWindow) return false;
  MacPoint at = send<MacPoint>(event, "locationInWindow");
  MacRect content = macContent();
  x = (int64_t)at.x;
  y = (int64_t)(content.height - at.y);
  return at.x >= 0 && at.y >= 0 && at.x < content.width && at.y < content.height && x < 65536 && y < 65536;
}

// The window's pictures go to the system in memory it shares with the graphics card
// (IOSurface, M550), which then turns the colours into the display's. A CGImage has
// that done here, for every pixel of every picture: 12 ms of a core at 2560 x 1640,
// and this 0.7. A few surfaces take turns, as the one on the screen cannot be written.
struct MacPart {
  int left = 0, top = 0, right = 0, bottom = 0;
  void add(const MacPart &b) {
    if (b.right <= b.left || b.bottom <= b.top) return;
    if (right <= left || bottom <= top) { *this = b; return; }
    left = std::min(left, b.left); top = std::min(top, b.top);
    right = std::max(right, b.right); bottom = std::max(bottom, b.bottom);
  }
};

struct MacSurfaces {
  void *(*create)(const void *) = nullptr;
  int (*lock)(void *, uint32_t, uint32_t *) = nullptr;
  int (*unlock)(void *, uint32_t, uint32_t *) = nullptr;
  void *(*base)(void *) = nullptr;
  size_t (*rowBytes)(void *) = nullptr;
  unsigned char (*inUse)(void *) = nullptr;
  void (*setValue)(void *, const void *, const void *) = nullptr;
  mach_port_t (*port)(void *) = nullptr;
  void *(*from)(mach_port_t) = nullptr;
  bool usable = false;
  int width = 0, height = 0;
  std::vector<void *> made;
  void *shown = nullptr;        // the one given to the window last
  // Which pixels of each are not those of the picture shown: what changed since it was
  // written last (macShowPart, M588).
  std::map<void *, MacPart> stale;
};

static MacSurfaces &macSurfaces() {
  static MacSurfaces s;
  static bool looked = false;
  if (looked) return s;
  looked = true;
  void *lib = dlopen("/System/Library/Frameworks/IOSurface.framework/IOSurface", RTLD_LAZY | RTLD_LOCAL);
  if (!lib) return s;
  s.create = (void *(*)(const void *))dlsym(lib, "IOSurfaceCreate");
  s.lock = (int (*)(void *, uint32_t, uint32_t *))dlsym(lib, "IOSurfaceLock");
  s.unlock = (int (*)(void *, uint32_t, uint32_t *))dlsym(lib, "IOSurfaceUnlock");
  s.base = (void *(*)(void *))dlsym(lib, "IOSurfaceGetBaseAddress");
  s.rowBytes = (size_t (*)(void *))dlsym(lib, "IOSurfaceGetBytesPerRow");
  s.inUse = (unsigned char (*)(void *))dlsym(lib, "IOSurfaceIsInUse");
  s.setValue = (void (*)(void *, const void *, const void *))dlsym(lib, "IOSurfaceSetValue");
  s.port = (mach_port_t (*)(void *))dlsym(lib, "IOSurfaceCreateMachPort");
  s.from = (void *(*)(mach_port_t))dlsym(lib, "IOSurfaceLookupFromMachPort");
  s.usable = s.create && s.port && s.from && s.lock && s.unlock && s.base && s.rowBytes && s.inUse && s.setValue && macConstant("kCGColorSpaceSRGB");
  return s;
}

static void *macMakeSurface(int width, int height) {
  MacSurfaces &s = macSurfaces();
  Id facts = send<Id>(objcClass("NSMutableDictionary"), "dictionary");
  auto fact = [&](const char *name, long value) {
    send<void, Id, Id>(facts, "setObject:forKey:", send<Id, long>(objcClass("NSNumber"), "numberWithLong:", value), macText(name));
  };
  fact("IOSurfaceWidth", width);
  fact("IOSurfaceHeight", height);
  fact("IOSurfaceBytesPerElement", 4);
  fact("IOSurfacePixelFormat", 0x42475241);   // BGRA
  void *made = s.create(facts);
  if (made) s.setValue(made, macText("IOSurfaceColorSpace"), macConstant("kCGColorSpaceSRGB"));
  return made;
}

// One of this size to write to; null when there is none to be had: too big for the graphics
// card, or all of them in use.
static void *macFreeSurface(int width, int height) {
  MacSurfaces &s = macSurfaces();
  if (!s.usable || width < 1 || height < 1 || width > 16384 || height > 16384) return nullptr;
  if (s.width != width || s.height != height) {
    for (void *one : s.made) send<void>(one, "release");
    s.made.clear();
    s.stale.clear();
    s.shown = nullptr;
    s.width = width;
    s.height = height;
  }
  void *free = nullptr;
  for (void *one : s.made) {
    if (one != s.shown && !s.inUse(one)) free = one;
  }
  if (!free && s.made.size() < 4) {
    free = macMakeSurface(width, height);
    if (!free) return nullptr;
    s.made.push_back(free);
    s.stale[free] = MacPart{0, 0, width, height};
  }
  return free;
}

// Pixels with red and blue changed places, which is all a surface's differ in.
static void macSwap(const unsigned char *in, unsigned char *out, int count) {
  for (int x = 0; x < count; x++) {
    uint32_t v;
    memcpy(&v, in + (size_t)x * 4, 4);
    v = (v & 0xFF00FF00) | ((v & 0xFF) << 16) | ((v >> 16) & 0xFF);
    memcpy(out + (size_t)x * 4, &v, 4);
  }
}

// A window that has shown nothing for two seconds keeps the surface on the screen alone:
// the others, each as large as the window (21 MB at 2560 x 1640), are made again when it
// next changes. Memory the system's allocator holds on to from pictures on their way here
// goes back too (M627).
static uint64_t macShownAt = 0;
static bool macRestWaits = false;

static void macRest(void *) {
  uint64_t idle = clock_gettime_nsec_np(CLOCK_MONOTONIC) - macShownAt;
  const uint64_t enough = 2000000000ull;
  if (idle < enough) {
    dispatch_after_f(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(enough - idle)), dispatch_get_main_queue(), nullptr, macRest);
    return;
  }
  macRestWaits = false;
  MacSurfaces &s = macSurfaces();
  for (void *one : s.made) {
    if (one == s.shown) continue;
    send<void>(one, "release");
    s.stale.erase(one);
  }
  s.made.clear();
  if (s.shown) s.made.push_back(s.shown);
  malloc_zone_pressure_relief(nullptr, 0);
}

static void macShownNow() {
  macShownAt = clock_gettime_nsec_np(CLOCK_MONOTONIC);
  if (macRestWaits) return;
  macRestWaits = true;
  dispatch_after_f(dispatch_time(DISPATCH_TIME_NOW, 2000000000ll), dispatch_get_main_queue(), nullptr, macRest);
}

// This surface now has the picture, which differs from the one shown before in this part.
static void macSurfaceDone(void *one, const MacPart &part) {
  MacSurfaces &s = macSurfaces();
  for (auto &other : s.stale) other.second.add(part);
  s.stale[one] = MacPart{};
  s.shown = one;
  macShownNow();
}

// A surface of this size with the picture (its bytes red, green, blue, cover), or null.
static void *macSurface(const unsigned char *from, int width, int height) {
  MacSurfaces &s = macSurfaces();
  void *free = macFreeSurface(width, height);
  if (!free || s.lock(free, 0, nullptr) != 0) return nullptr;
  unsigned char *to = (unsigned char *)s.base(free);
  size_t row = s.rowBytes(free);
  for (int y = 0; y < height; y++) macSwap(from + (size_t)y * width * 4, to + y * row, width);
  s.unlock(free, 0, nullptr);
  macSurfaceDone(free, MacPart{0, 0, width, height});
  return free;
}

// A surface with the picture shown and this part (its pixels alone, row after row) over it,
// or null. What the surface missed since it was written last comes from the one shown, which
// may be read while it is on the screen.
static void *macSurfaceWith(const unsigned char *from, const MacPart &part) {
  MacSurfaces &s = macSurfaces();
  void *shown = s.shown;
  void *free = shown ? macFreeSurface(s.width, s.height) : nullptr;
  if (!free || s.lock(free, 0, nullptr) != 0) return nullptr;
  if (s.lock(shown, 1, nullptr) != 0) { s.unlock(free, 0, nullptr); return nullptr; }
  unsigned char *to = (unsigned char *)s.base(free), *old = (unsigned char *)s.base(shown);
  size_t row = s.rowBytes(free), oldRow = s.rowBytes(shown);
  MacPart missed = s.stale[free];
  for (int y = missed.top; y < missed.bottom; y++) {
    memcpy(to + y * row + (size_t)missed.left * 4, old + y * oldRow + (size_t)missed.left * 4, (size_t)(missed.right - missed.left) * 4);
  }
  s.unlock(shown, 1, nullptr);
  int width = part.right - part.left;
  for (int y = part.top; y < part.bottom; y++) macSwap(from + (size_t)(y - part.top) * width * 4, to + y * row + (size_t)part.left * 4, width);
  s.unlock(free, 0, nullptr);
  macSurfaceDone(free, part);
  return free;
}

// The picture shown, when it could not be put in a surface: 12 bytes of its size and scale,
// and its pixels.
static std::string *macBare = nullptr;

static void macScenesPlace();

static void macShow(void *given) {
  macScenesPlace();
  std::string *picture = (std::string *)given;
  if (macBare != picture) delete macBare;
  macBare = nullptr;
  int width = 0, height = 0;
  memcpy(&width, picture->data(), 4);
  memcpy(&height, picture->data() + 4, 4);
  int scale = 1;
  memcpy(&scale, picture->data() + 8, 4);
  if (void *surface = macSurface((const unsigned char *)picture->data() + 12, width, height)) {
    send<void, double>(macLayer, "setContentsScale:", (double)scale);
    send<void, Id>(macLayer, "setContents:", surface);
    delete picture;
    return;
  }
  Id made = send<Id>(objcClass("NSBitmapImageRep"), "alloc");
  Id rep = send<Id, unsigned char **, long, long, long, long, bool, bool, Id, long, long>(made,
    "initWithBitmapDataPlanes:pixelsWide:pixelsHigh:bitsPerSample:samplesPerPixel:hasAlpha:isPlanar:colorSpaceName:bytesPerRow:bitsPerPixel:",
    (unsigned char **)nullptr, (long)width, (long)height, 8L, 4L, true, false, macConstant("NSDeviceRGBColorSpace"), (long)width * 4, 32L);
  if (rep) {
    memcpy(send<unsigned char *>(rep, "bitmapData"), picture->data() + 12, (size_t)width * height * 4);
    // A picture pixel is one point of the screen, or a part of one for a picture drawn
    // at the display's scale (the system sets the layer's scale to the display's, and
    // again when the window moves to another display, so it is set with every picture).
    send<void, double>(macLayer, "setContentsScale:", (double)scale);
    send<void, Id>(macLayer, "setContents:", send<Id>(rep, "CGImage"));
    send<void>(rep, "release");
  }
  macBare = picture;
  macSurfaces().shown = nullptr;
}

// A part of the picture shown: the whole's width and height, the part's corner, width and
// height, and the scale, 4 bytes each, then its pixels.
static void macShowPart(void *given) {
  macScenesPlace();
  std::string *said = (std::string *)given;
  int n[7];
  memcpy(n, said->data(), sizeof n);
  const unsigned char *pixels = (const unsigned char *)said->data() + sizeof n;
  MacPart part{n[2], n[3], n[2] + n[4], n[3] + n[5]};
  MacSurfaces &s = macSurfaces();
  if (s.shown && s.width == n[0] && s.height == n[1]) {
    if (void *surface = macSurfaceWith(pixels, part)) {
      send<void, double>(macLayer, "setContentsScale:", (double)n[6]);
      send<void, Id>(macLayer, "setContents:", surface);
      delete said;
      return;
    }
    // No surface is free: the whole picture, read back, goes the other way.
    std::string *whole = new std::string();
    whole->append((const char *)&n[0], 4).append((const char *)&n[1], 4).append((const char *)&n[6], 4).resize(12 + (size_t)n[0] * n[1] * 4);
    if (s.lock(s.shown, 1, nullptr) == 0) {
      for (int y = 0; y < n[1]; y++) macSwap((unsigned char *)s.base(s.shown) + y * s.rowBytes(s.shown), (unsigned char *)&(*whole)[12 + (size_t)y * n[0] * 4], n[0]);
      s.unlock(s.shown, 1, nullptr);
    }
    macBare = whole;
  }
  if (macBare && memcmp(macBare->data(), n, 8) == 0) {
    for (int y = 0; y < n[5]; y++) memcpy(&(*macBare)[12 + ((size_t)(n[3] + y) * n[0] + n[2]) * 4], pixels + (size_t)y * n[4] * 4, (size_t)n[4] * 4);
    macShow(macBare);
  }
  delete said;
}

// Layers: pictures of their own over the window's, each with a place and a level.
// What the program says about them waits (layerOps) until it presents them, and is
// then done at once on the first thread, so that the screen never shows a part of it.
struct LayerOp {
  int op;                // 1 made, 2 a picture, 3 a place, 4 removed
  int id;
  int a, b;              // the level; the picture's width and height; the place
  std::string pixels;
};
struct MacLayer {
  Id layer;
  int level;
  int x, y, width, height;
};
static std::map<int, MacLayer> macLayers;   // the first thread's

// A layer's place is counted from the window's top left corner, the system's from
// the bottom: it is set again when the window's height changes.
static void macPlaceLayer(const MacLayer &one) {
  MacRect content = macContent();
  MacRect frame = {(double)one.x, content.height - one.y - one.height, (double)one.width, (double)one.height};
  send<void, MacRect>(one.layer, "setFrame:", frame);
}

static void macLayerPicture(MacLayer &one, const LayerOp &op) {
  Id made = send<Id>(objcClass("NSBitmapImageRep"), "alloc");
  Id rep = send<Id, unsigned char **, long, long, long, long, bool, bool, Id, long, long>(made,
    "initWithBitmapDataPlanes:pixelsWide:pixelsHigh:bitsPerSample:samplesPerPixel:hasAlpha:isPlanar:colorSpaceName:bytesPerRow:bitsPerPixel:",
    (unsigned char **)nullptr, (long)op.a, (long)op.b, 8L, 4L, true, false, macConstant("NSDeviceRGBColorSpace"), (long)op.a * 4, 32L);
  if (!rep) return;
  unsigned char *to = send<unsigned char *>(rep, "bitmapData");
  const unsigned char *from = (const unsigned char *)op.pixels.data();
  size_t count = (size_t)op.a * op.b;
  memcpy(to, from, count * 4);
  // The system wants the colours already scaled by how much the pixel covers.
  for (size_t i = 0; i < count; i++) {
    unsigned alpha = to[i * 4 + 3];
    if (alpha != 255) {
      to[i * 4] = (unsigned char)(to[i * 4] * alpha / 255);
      to[i * 4 + 1] = (unsigned char)(to[i * 4 + 1] * alpha / 255);
      to[i * 4 + 2] = (unsigned char)(to[i * 4 + 2] * alpha / 255);
    }
  }
  send<void, double>(one.layer, "setContentsScale:", 1.0);
  send<void, Id>(one.layer, "setContents:", send<Id>(rep, "CGImage"));
  send<void>(rep, "release");
  one.width = op.a;
  one.height = op.b;
}

static void macLayersApply(void *given) {
  std::vector<LayerOp> *ops = (std::vector<LayerOp> *)given;
  // Without the system's own half-second glide to the new place and picture.
  Id transaction = objcClass("CATransaction");
  send<void>(transaction, "begin");
  send<void, bool>(transaction, "setDisableActions:", true);
  for (const LayerOp &op : *ops) {
    if (op.op == 1) {
      Id layer = send<Id>(objcClass("CALayer"), "layer");
      if (!layer) continue;
      if (Id nearest = macConstant("kCAFilterNearest")) send<void, Id>(layer, "setMagnificationFilter:", nearest);
      // The window's layers are in the order they are seen in, the lowest first: this
      // one goes over those of its level and of the levels under it.
      unsigned under = 0;
      for (auto &one : macLayers) under += one.second.level <= op.a ? 1 : 0;
      send<void, Id, unsigned>(macLayer, "insertSublayer:atIndex:", layer, under);
      macLayers[op.id] = MacLayer{layer, op.a, 0, 0, 0, 0};
      continue;
    }
    auto found = macLayers.find(op.id);
    if (found == macLayers.end()) continue;
    if (op.op == 2) {
      macLayerPicture(found->second, op);
      macPlaceLayer(found->second);
    } else if (op.op == 3) {
      found->second.x = op.a;
      found->second.y = op.b;
      macPlaceLayer(found->second);
    } else if (op.op == 4) {
      send<void>(found->second.layer, "removeFromSuperlayer");
      macLayers.erase(found);
    }
  }
  send<void>(transaction, "commit");
  delete ops;
}

// --- Scenes (M607): what a 3D helper draws, under the window's picture ---
//
// A helper process draws each frame into memory of the graphics card (an IOSurface) and
// hands it over here, on a port of its own: found by a name nobody else knows, and listened
// to only when it comes from that process. The frame goes under the window's picture, seen
// through the hole the program painted for it, so whatever lies over the scene (a button, a
// menu, a round corner) is painted as anywhere else. The pixels are never copied.

// A frame on its way: whose view it is, and the memory with it. The reply, when it is on the
// screen, lets the next one come.
struct SceneFrame {
  mach_msg_header_t head;
  mach_msg_body_t body;
  mach_msg_port_descriptor_t surface;
  int32_t view;
};

// The most views one tool's scenes have.
static const int sceneViews = 4;

struct Scene {
  mach_port_t port = 0;
  std::atomic<int> from{0};     // the helper's process; 0: not known yet
  std::atomic<int> coming[sceneViews] = {};   // frames taken and not on the screen yet
  // The first thread's:
  Id layers[sceneViews] = {};
  double places[sceneViews][4] = {};
};
static std::mutex sceneLock;
static std::map<int, std::shared_ptr<Scene>> scenes;
static int sceneCount = 0;

struct SceneShown {
  std::shared_ptr<Scene> scene;
  int view;
  void *surface;
  mach_port_t reply;
};

static void macPlaceScene(Scene &scene, int view) {
  if (!scene.layers[view]) return;
  const double *at = scene.places[view];
  send<void, MacRect>(scene.layers[view], "setFrame:", MacRect{at[0], macContent().height - at[1] - at[3], at[2], at[3]});
  send<void, bool>(scene.layers[view], "setHidden:", at[2] <= 0 || at[3] <= 0);
}

static void macSceneShow(void *given) {
  SceneShown *frame = (SceneShown *)given;
  if (macPaper) {
    Id &layer = frame->scene->layers[frame->view];
    if (!layer) {
      layer = send<Id>(send<Id>(objcClass("CALayer"), "layer"), "retain");
      macStill(layer);
      send<void, bool>(layer, "setOpaque:", true);
      send<void, Id, unsigned>(macPaper, "insertSublayer:atIndex:", layer, 0U);
      macPlaceScene(*frame->scene, frame->view);
    }
    send<void, Id>(layer, "setContents:", frame->surface);
  }
  send<void>(frame->surface, "release");
  frame->scene->coming[frame->view]--;
  if (frame->reply) {
    mach_msg_header_t taken = {};
    taken.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_MOVE_SEND_ONCE, 0);
    taken.msgh_size = sizeof taken;
    taken.msgh_remote_port = frame->reply;
    if (mach_msg(&taken, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof taken, 0, 0, 0, 0) != 0) mach_msg_destroy(&taken);
  }
  delete frame;
}

// A frame as a helper makes them: of no more pixels than a scene may have, four bytes each.
static bool sceneFits(void *surface) {
  static auto width = (size_t (*)(void *))dlsym(RTLD_DEFAULT, "IOSurfaceGetWidth");
  static auto height = (size_t (*)(void *))dlsym(RTLD_DEFAULT, "IOSurfaceGetHeight");
  static auto format = (uint32_t (*)(void *))dlsym(RTLD_DEFAULT, "IOSurfaceGetPixelFormat");
  if (!width || !height || !format) return false;
  size_t w = width(surface), h = height(surface);
  return w >= 1 && h >= 1 && w <= 16384 && h <= 16384 && w * h <= 8294400 && format(surface) == 0x42475241;
}

// Takes the frames as they come, until the scene is closed.
static void sceneHear(std::shared_ptr<Scene> scene) {
  struct { SceneFrame frame; mach_msg_audit_trailer_t trailer; char more[256]; } in;
  while (true) {
    memset(&in, 0, sizeof in);
    int options = MACH_RCV_MSG | MACH_RCV_TRAILER_TYPE(MACH_MSG_TRAILER_FORMAT_0) | MACH_RCV_TRAILER_ELEMENTS(MACH_RCV_TRAILER_AUDIT);
    kern_return_t got = mach_msg(&in.frame.head, options, 0, sizeof in, scene->port, 0, 0);
    if (got == MACH_RCV_TOO_LARGE) continue;
    if (got != 0) return;
    const SceneFrame &f = in.frame;
    bool whole = (f.head.msgh_bits & MACH_MSGH_BITS_COMPLEX) && f.head.msgh_size == sizeof(SceneFrame) && f.body.msgh_descriptor_count == 1 && f.surface.type == MACH_MSG_PORT_DESCRIPTOR;
    // Who sent it, as the system says.
    mach_msg_audit_trailer_t said;
    memcpy(&said, (char *)&in + round_msg(f.head.msgh_size), sizeof said);
    void *surface = nullptr;
    // One frame of a view at a time: a helper that sends more, whatever made it, gives the
    // first thread no more to do, and its other frames are gone.
    bool wanted = whole && f.view >= 0 && f.view < sceneViews && (int)said.msgh_audit.val[5] == scene->from.load() && scene->coming[f.view].load() == 0;
    if (wanted) surface = macSurfaces().from ? macSurfaces().from(f.surface.name) : nullptr;
    if (surface && !sceneFits(surface)) {
      send<void>(surface, "release");
      surface = nullptr;
    }
    if (!surface) { mach_msg_destroy(&in.frame.head); continue; }
    scene->coming[f.view]++;
    mach_port_deallocate(mach_task_self(), f.surface.name);
    bool answered = MACH_MSGH_BITS_REMOTE(f.head.msgh_bits) == MACH_MSG_TYPE_MOVE_SEND_ONCE;
    dispatch_async_f(dispatch_get_main_queue(), new SceneShown{scene, f.view, surface, answered ? f.head.msgh_remote_port : 0}, macSceneShow);
  }
}

static int sceneOpen(const std::string &name) {
  if (!windowOpen) return 0;
  auto scene = std::make_shared<Scene>();
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  if (!macSurfaces().usable || bootstrap_check_in(bootstrap_port, name.c_str(), &scene->port) != 0) return 0;
#pragma clang diagnostic pop
  std::thread(sceneHear, scene).detach();
  std::lock_guard<std::mutex> lock(sceneLock);
  scenes[++sceneCount] = scene;
  return sceneCount;
}

static std::shared_ptr<Scene> sceneOf(int id) {
  std::lock_guard<std::mutex> lock(sceneLock);
  auto found = scenes.find(id);
  return found == scenes.end() ? nullptr : found->second;
}

static void macSceneGone(void *given) {
  std::shared_ptr<Scene> *scene = (std::shared_ptr<Scene> *)given;
  for (Id &layer : (*scene)->layers) {
    if (!layer) continue;
    send<void>(layer, "removeFromSuperlayer");
    send<void>(layer, "release");
    layer = nullptr;
  }
  delete scene;
}

static void sceneClose(int id) {
  std::shared_ptr<Scene> scene = sceneOf(id);
  if (!scene) return;
  { std::lock_guard<std::mutex> lock(sceneLock); scenes.erase(id); }
  mach_port_mod_refs(mach_task_self(), scene->port, MACH_PORT_RIGHT_RECEIVE, -1);
  dispatch_async_f(dispatch_get_main_queue(), new std::shared_ptr<Scene>(scene), macSceneGone);
}

// New places, said together with the picture that has the holes for them, so that the screen
// has both or neither.
struct ScenePlace {
  std::shared_ptr<Scene> scene;
  int view;
  double at[4];
};
static std::vector<ScenePlace> scenePlaces;   // under sceneLock

static void macScenesPlace() {
  std::vector<ScenePlace> now;
  { std::lock_guard<std::mutex> lock(sceneLock); now.swap(scenePlaces); }
  for (const ScenePlace &one : now) {
    memcpy(one.scene->places[one.view], one.at, sizeof one.at);
    macPlaceScene(*one.scene, one.view);
  }
}

static void macScenesPlaceNow(void *) { macScenesPlace(); }

static void macScenesAgain() {
  std::vector<std::shared_ptr<Scene>> all;
  { std::lock_guard<std::mutex> lock(sceneLock); for (auto &one : scenes) all.push_back(one.second); }
  for (auto &scene : all) for (int view = 0; view < sceneViews; view++) macPlaceScene(*scene, view);
}

// The helper's side: the window to send frames to, looked up by its name before the helper is
// closed in (gpu/device.cpp).
static mach_port_t sceneWindow = 0;
static mach_port_t sceneAnswers = 0;
static int sceneOwed = 0;       // frames sent and not answered yet

bool sceneFind(const std::string &name) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  if (bootstrap_look_up(bootstrap_port, name.c_str(), &sceneWindow) != 0) return false;
#pragma clang diagnostic pop
  return macObjects("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics") && macSurfaces().usable && mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &sceneAnswers) == 0;
}

// Memory of the graphics card for a frame.
void *sceneSurface(int width, int height) { return macSurfaces().usable ? macMakeSurface(width, height) : nullptr; }
void sceneSurfaceDrop(void *surface) { send<void>(surface, "release"); }
bool sceneSurfaceInUse(void *surface) { return macSurfaces().inUse(surface); }

// Waits until the frame sent last was taken; false when the window does not answer.
static bool sceneAnswered(int milliseconds) {
  while (sceneOwed > 0) {
    struct { mach_msg_header_t head; char more[256]; } in = {};
    kern_return_t got = mach_msg(&in.head, MACH_RCV_MSG | MACH_RCV_TIMEOUT, 0, sizeof in, sceneAnswers, (mach_msg_timeout_t)milliseconds, 0);
    if (got != 0) return false;
    mach_msg_destroy(&in.head);
    sceneOwed--;
  }
  return true;
}

// False: the window has not taken the frame before, and gets this one not.
bool sceneSend(void *surface, int view) {
  if (!sceneAnswered(250)) return false;
  SceneFrame out = {};
  out.head.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, MACH_MSG_TYPE_MAKE_SEND_ONCE) | MACH_MSGH_BITS_COMPLEX;
  out.head.msgh_size = sizeof out;
  out.head.msgh_remote_port = sceneWindow;
  out.head.msgh_local_port = sceneAnswers;
  out.body.msgh_descriptor_count = 1;
  out.surface.name = macSurfaces().port(surface);
  out.surface.disposition = MACH_MSG_TYPE_MOVE_SEND;
  out.surface.type = MACH_MSG_PORT_DESCRIPTOR;
  out.view = view;
  if (mach_msg(&out.head, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof out, 0, 0, 250, 0) != 0) { mach_msg_destroy(&out.head); return false; }
  sceneOwed++;
  return true;
}

// The window's height changed: the layers keep their places from its top.
static void macLayersAgain() {
  macScenesAgain();
  if (macLayers.empty()) return;
  Id transaction = objcClass("CATransaction");
  send<void>(transaction, "begin");
  send<void, bool>(transaction, "setDisableActions:", true);
  for (auto &one : macLayers) macPlaceLayer(one.second);
  send<void>(transaction, "commit");
}

static void macTitle(void *given) {
  std::string *title = (std::string *)given;
  send<void, Id>(macWindow, "setTitle:", macText(*title));
  delete title;
}

// The program's picture in the Dock and where programs are switched, from a picture file.
static void macIcon(void *given) {
  std::string *file = (std::string *)given;
  Id data = send<Id, const void *, unsigned long>(objcClass("NSData"), "dataWithBytes:length:", (const void *)file->data(), (unsigned long)file->size());
  Id image = send<Id, Id>(send<Id>(objcClass("NSImage"), "alloc"), "initWithData:", data);
  if (image) {
    send<void, Id>(macApp, "setApplicationIconImage:", image);
    send<void>(image, "release");
  }
  delete file;
}

static void macClose(void *) { send<void>(macWindow, "close"); }

// The system's cursors, in the order of std/window's Pointer; the last, no pointer
// at all, is a cursor with an empty picture.
static Id macCursor(int shape) {
  static const char *names[] = {"arrowCursor", "pointingHandCursor", "IBeamCursor", "crosshairCursor", "openHandCursor",
    "closedHandCursor", "operationNotAllowedCursor", "resizeLeftRightCursor", "resizeUpDownCursor", "dragCopyCursor",
    "dragLinkCursor", "contextualMenuCursor", "IBeamCursorForVerticalLayout"};
  if (shape == 13) {
    static Id hidden = nullptr;
    if (!hidden) {
      Id image = send<Id, MacPoint>(send<Id>(objcClass("NSImage"), "alloc"), "initWithSize:", MacPoint{1, 1});
      hidden = send<Id, Id, MacPoint>(send<Id>(objcClass("NSCursor"), "alloc"), "initWithImage:hotSpot:", image, MacPoint{0, 0});
    }
    return hidden;
  }
  return send<Id>(objcClass("NSCursor"), names[shape >= 0 && shape < 13 ? shape : 0]);
}

static void macPointer(bool overPicture) {
  send<void>(macCursor(overPicture ? windowPointer.load() : 0), "set");
}

static void macPointerNow(void *) {
  MacPoint at = send<MacPoint>(macWindow, "mouseLocationOutsideOfEventStream");
  MacRect content = macContent();
  if (send<bool>(macWindow, "isKeyWindow") && at.x >= 0 && at.y >= 0 && at.x < content.width && at.y < content.height) macPointer(true);
}

// The mouse is over the picture no more: the program is told once.
static void macMouseLeft() {
  if (macMouseOver) windowEvent(8LL << 56);
  macMouseOver = false;
}

// Serves the window until the process ends.
static void macServe() {
  Id mode = macConstant("NSDefaultRunLoopMode");
  Id forever = send<Id>(objcClass("NSDate"), "distantFuture");
  bool closed = false;
  for (;;) {
    Id pool = send<Id>(send<Id>(objcClass("NSAutoreleasePool"), "alloc"), "init");
    Id event = send<Id, unsigned long, Id, Id, bool>(macApp, "nextEventMatchingMask:untilDate:inMode:dequeue:", ~0UL, forever, mode, true);
    if (event) {
      unsigned long type = send<unsigned long>(event, "type");
      int64_t x = 0, y = 0;
      bool passOn = true;
      if (windowStrokes && (type == 10 || type == 11 || type == 12)) macStroke(event, type);
      if (windowCaptured && type == 10 && send<unsigned short>(event, "keyCode") == 53) {
        // Esc gives the mouse back, whatever the program does.
        macFree();
        passOn = false;
      } else if (windowCaptured && (type == 5 || type == 6 || type == 7 || type == 27)) {
        auto far = [](double by) { return std::min<int64_t>((1 << 28) - 1, std::max<int64_t>(0, (int64_t)std::llround(by * 256) + (1 << 27))); };
        windowEvent((12LL << 56) | (far(send<double>(event, "deltaX")) << 28) | far(send<double>(event, "deltaY")));
        passOn = false;
      } else if (type == 10) {
        unsigned long flags = send<unsigned long>(event, "modifierFlags");
        macKey(event);
        // Keys go to the program only (the system would beep at a window that takes
        // none), except with Command, which the system may know.
        passOn = ((flags >> 20) & 1) != 0;
      } else if (type == 11) {
        passOn = false;
      } else if ((type == 1 || type == 3 || type == 25) && macPlace(event, x, y)) {
        // With the keys held, in the bits a key has them (M645): Shift-click, Command-drag.
        unsigned long flags = send<unsigned long>(event, "modifierFlags");
        int64_t held = (int64_t)((((flags >> 20) & 1) << 35) | (((flags >> 19) & 1) << 34) | (((flags >> 18) & 1) << 33) | (((flags >> 17) & 1) << 32));
        windowEvent((2LL << 56) | ((int64_t)(type == 1 ? 0 : type == 3 ? 1 : 2) << 48) | held | (y << 16) | x);
      } else if ((type == 2 || type == 4 || type == 26) && macPlace(event, x, y)) {
        windowEvent((3LL << 56) | ((int64_t)(type == 2 ? 0 : type == 4 ? 1 : 2) << 48) | (y << 16) | x);
      } else if (type == 2 || type == 4 || type == 26) {
        // Let go outside, after a press in the picture.
        if (send<Id>(event, "window") == macWindow) macMouseLeft();
      } else if (type == 9) {
        if (macArea && send<Id>(event, "trackingArea") == macArea && send<unsigned long>(objcClass("NSEvent"), "pressedMouseButtons") == 0) macMouseLeft();
      } else if (type == 5 || type == 6 || type == 7 || type == 27) {
        bool over = macPlace(event, x, y);
        if (over) {
          macMouseOver = true;
          windowEvent((7LL << 56) | (y << 16) | x);
        } else if (type == 5) {
          macMouseLeft();
        }
        if (send<Id>(event, "window") == macWindow) macPointer(over);
      } else if (type == 22 && macPlace(event, x, y)) {
        // A wheel counts lines, a trackpad points: a line is three text lines here.
        double scale = send<bool>(event, "hasPreciseScrollingDeltas") ? 1.0 : 48.0;
        int64_t down = (int64_t)(-send<double>(event, "scrollingDeltaY") * scale);
        int64_t right = (int64_t)(-send<double>(event, "scrollingDeltaX") * scale);
        down = (down < -2047 ? -2047 : down > 2047 ? 2047 : down) + 2048;
        right = (right < -2047 ? -2047 : right > 2047 ? 2047 : right) + 2048;
        if (down != 2048 || right != 2048) windowEvent((4LL << 56) | (right << 44) | (down << 32) | (y << 16) | x);
      }
      if (passOn) send<void, Id>(macApp, "sendEvent:", event);
    }
    if (!closed && !send<bool>(macWindow, "isVisible") && !send<bool>(macWindow, "isMiniaturized")) {
      closed = true;
      windowEvent(6LL << 56);
    }
    MacRect content = macContent();
    if (!closed && ((int)content.width != windowWidth || (int)content.height != windowHeight)) {
      windowWidth = (int)content.width;
      windowHeight = (int)content.height;
      macLayersAgain();
      windowEvent((5LL << 56) | ((int64_t)(windowHeight & 0xFFFF) << 16) | (windowWidth & 0xFFFF));
    }
    send<void>(pool, "drain");
  }
}

static void onFirstThread(void (*work)(void *), void *context) { dispatch_async_f(dispatch_get_main_queue(), context, work); }
#endif

// The program's thread has finished. With a window the first thread is busy serving it
// and never looks, so the process ends here.
static void programIsOver(int code) {
  std::unique_lock<std::mutex> lock(windowLock);
  programEnded = true;
  windowChange.notify_all();
  if (windowOpen) {
    restoreTerminal();
    _exit(code);
  }
}

// On the first thread: waits for the program to end, or serves its window.
static void serveProgram() {
  std::unique_lock<std::mutex> lock(windowLock);
  windowChange.wait(lock, [] { return windowWanted || programEnded; });
  if (!windowWanted) return;
#ifdef __APPLE__
  lock.unlock();
  bool opened = macOpen();
  lock.lock();
  windowOpen = opened;
  windowAnswered = true;
  windowChange.notify_all();
  if (opened) {
    lock.unlock();
    macServe();
  }
#else
  windowAnswered = true;
  windowChange.notify_all();
#endif
  windowChange.wait(lock, [] { return programEnded; });
}

extern "C" int64_t host_window_open(Ref title, int64_t size) {
  std::unique_lock<std::mutex> lock(windowLock);
  if (windowWanted) return 0;
  windowTitle = textOf(title);
  windowWidth = (int)((size >> 16) & 0xFFFF);
  windowHeight = (int)(size & 0xFFFF);
  windowWanted = true;
  windowChange.notify_all();
  windowChange.wait(lock, [] { return windowAnswered; });
  // Open: the display's scale, 1 or more (M468).
  return windowOpen ? windowScale : 0;
}

// size: width in bits 16-31, height in bits 0-15, and from bit 32 how many picture
// pixels make one point of the window (0 or 1: one; 2 for a Retina display, M468).
extern "C" int64_t host_window_show(Ref pixels, int64_t size) {
#ifdef __APPLE__
  int width = (int)((size >> 16) & 0xFFFF), height = (int)(size & 0xFFFF);
  int scale = (int)((size >> 32) & 0xFF);
  if (scale < 1) scale = 1;
  if (!windowOpen || width <= 0 || height <= 0 || lengthOf(pixels) < (uint64_t)width * height * 4) return 0;
  std::string *picture = new std::string();
  picture->append((const char *)&width, 4).append((const char *)&height, 4).append((const char *)&scale, 4).append((const char *)pixels + 16, (size_t)width * height * 4);
  onFirstThread(macShow, picture);
  return 1;
#else
  return 0;
#endif
}

extern "C" int64_t host_window_title(Ref title) {
#ifdef __APPLE__
  if (!windowOpen) return 0;
  onFirstThread(macTitle, new std::string(textOf(title)));
  return 1;
#else
  return 0;
#endif
}

extern "C" int64_t host_window_close() {
#ifdef __APPLE__
  if (!windowOpen) return 0;
  onFirstThread(macClose, nullptr);
  return 1;
#else
  return 0;
#endif
}

extern "C" int64_t host_window_pointer(int64_t shape) {
#ifdef __APPLE__
  if (!windowOpen) return 0;
  if (windowPointer.exchange((int)shape) != (int)shape) onFirstThread(macPointerNow, nullptr);
  return 1;
#else
  return 0;
#endif
}

// A layer of the window. `what`: what to do in bits 60 and up, the layer's number in
// bits 32-55, the rest in bits 0-31:
//   1 make one (the rest: its level); answers its number
//   2 its picture (width in bits 16-31, height in 0-15; `pixels` four bytes a pixel)
//   3 its place (x + 32768 in bits 16-31, y + 32768 in 0-15)
//   4 take it away
//   5 show everything said since the last time, at once
//   6 no layer: the program's icon, a picture file in place of the pixels
//   7 no layer: a part of the window's own picture (macShowPart has what is in `pixels`)
//   0 no layer: whether the person has the system show less motion
//   8 no layer: a place for a 3D helper's frames (M607), its name in `pixels`; answers its
//     number, 0 when there is none to be had. 9: the process its frames come from (the rest).
//   10 where a view of it is, seen with the next picture: in `pixels` five numbers of 4
//     bytes, the view and its x, y, width and height in 1/256 of a point; no width: hidden.
//     1 in the rest: at once
//   11 done with it
#ifdef __APPLE__
static void macLessMotion(void *given) {
  Id workspace = send<Id>(objcClass("NSWorkspace"), "sharedWorkspace");
  *(bool *)given = workspace && send<bool>(workspace, "accessibilityDisplayShouldReduceMotion");
}

static std::mutex layerLock;
static std::vector<LayerOp> layerOps;
static int layerCount = 0;
#endif

// 12: whether keys going down and up are told, 13: whether the mouse is captured (0: it cannot
// be, the keys go to another window), 14: the display's next picture is told, once (M608)
extern "C" int64_t host_window_layer(Ref pixels, int64_t what) {
#ifdef __APPLE__
  int op = (int)((what >> 60) & 15), id = (int)((what >> 32) & 0xFFFFFF);
  int high = (int)((what >> 16) & 0xFFFF), low = (int)(what & 0xFFFF);
  if (op >= 12) {
    if (!windowOpen) return 0;
    if (op == 12) windowStrokes = low == 1;
    if (op == 13) {
      if (low == 1 && !windowHasKeys) return 0;
      windowCaptured = low == 1;
      onFirstThread(macCapture, low == 1 ? macWindow : nullptr);
    }
    if (op == 14) {
      windowTick = true;
      onFirstThread(macClockOn, nullptr);
    }
    return 1;
  }
  if (op == 8) return sceneOpen(textOf(pixels));
  if (op >= 9) {
    std::shared_ptr<Scene> scene = sceneOf(id);
    if (!scene) return 0;
    if (op == 9) scene->from = (int)(what & 0xFFFFFFFF);
    if (op == 10) {
      int32_t n[5];
      if (lengthOf(pixels) < sizeof n) return 0;
      memcpy(n, (const char *)pixels + 16, sizeof n);
      if (n[0] < 0 || n[0] >= sceneViews) return 0;
      {
        std::lock_guard<std::mutex> lock(sceneLock);
        scenePlaces.push_back(ScenePlace{scene, n[0], {n[1] / 256.0, n[2] / 256.0, n[3] / 256.0, n[4] / 256.0}});
      }
      if (low == 1) onFirstThread(macScenesPlaceNow, nullptr);
    }
    if (op == 11) sceneClose(id);
    return 1;
  }
  if (!windowOpen) return 0;
  if (op == 0) {
    bool less = false;
    dispatch_sync_f(dispatch_get_main_queue(), &less, macLessMotion);
    return less;
  }
  std::lock_guard<std::mutex> lock(layerLock);
  switch (op) {
    case 1:
      layerCount += 1;
      layerOps.push_back(LayerOp{1, layerCount, (int)(int32_t)(what & 0xFFFFFFFF), 0, std::string()});
      return layerCount;
    case 2:
      if (high <= 0 || low <= 0 || lengthOf(pixels) < (uint64_t)high * low * 4) return 0;
      layerOps.push_back(LayerOp{2, id, high, low, std::string((const char *)pixels + 16, (size_t)high * low * 4)});
      return 1;
    case 3:
      layerOps.push_back(LayerOp{3, id, high - 32768, low - 32768, std::string()});
      return 1;
    case 4:
      layerOps.push_back(LayerOp{4, id, 0, 0, std::string()});
      return 1;
    case 5:
      if (!layerOps.empty()) {
        std::vector<LayerOp> *ops = new std::vector<LayerOp>();
        ops->swap(layerOps);
        onFirstThread(macLayersApply, ops);
      }
      return 1;
    case 6:
      onFirstThread(macIcon, new std::string((const char *)pixels + 16, (size_t)lengthOf(pixels)));
      return 1;
    case 7: {
      int32_t n[7];
      if (lengthOf(pixels) < sizeof n) return 0;
      memcpy(n, (const char *)pixels + 16, sizeof n);
      auto fits = [](int64_t at, int64_t size, int64_t room) { return at >= 0 && size > 0 && room <= 65535 && at + size <= room; };
      if (!fits(n[2], n[4], n[0]) || !fits(n[3], n[5], n[1]) || lengthOf(pixels) < sizeof n + (uint64_t)n[4] * n[5] * 4) return 0;
      onFirstThread(macShowPart, new std::string((const char *)pixels + 16, sizeof n + (size_t)n[4] * n[5] * 4));
      return 1;
    }
  }
  return 0;
#else
  return 0;
#endif
}

#ifdef __APPLE__
// Text to put on the clipboard, or what was on it: its text, or its picture as a
// PNG file when `picture` is asked for.
struct MacClip {
  std::string text;
  bool put;
  bool picture;
};

// The bytes of an NSData.
static std::string macBytes(Id data) {
  if (!data) return std::string();
  const char *bytes = send<const char *>(data, "bytes");
  unsigned long size = send<unsigned long>(data, "length");
  return bytes ? std::string(bytes, size) : std::string();
}

// The picture on the clipboard as a PNG file: a PNG as it is (a screenshot), any
// other picture (TIFF, as most programs put one) turned into one; "" when there is none.
static std::string macClipboardPicture(Id board) {
  Id png = macConstant("NSPasteboardTypePNG");
  std::string found = png ? macBytes(send<Id, Id>(board, "dataForType:", png)) : std::string();
  if (!found.empty()) return found;
  Id tiff = macConstant("NSPasteboardTypeTIFF");
  Id data = tiff ? send<Id, Id>(board, "dataForType:", tiff) : nullptr;
  if (!data) return std::string();
  Id rep = send<Id, Id>(objcClass("NSBitmapImageRep"), "imageRepWithData:", data);
  if (!rep) return std::string();
  // NSBitmapImageFileTypePNG is 4.
  return macBytes(send<Id, unsigned long, Id>(rep, "representationUsingType:properties:", 4UL, send<Id>(objcClass("NSDictionary"), "dictionary")));
}

static void macClipboard(void *given) {
  MacClip *clip = (MacClip *)given;
  Id board = send<Id>(objcClass("NSPasteboard"), "generalPasteboard");
  Id kind = macConstant("NSPasteboardTypeString");
  if (!board || !kind) return;
  if (clip->picture) {
    clip->text = macClipboardPicture(board);
  } else if (clip->put) {
    send<long>(board, "clearContents");
    send<bool, Id, Id>(board, "setString:forType:", macText(clip->text), kind);
  } else {
    Id found = send<Id, Id>(board, "stringForType:", kind);
    const char *utf8 = found ? send<const char *>(found, "UTF8String") : nullptr;
    clip->text = utf8 ? utf8 : "";
  }
}
#endif

// The system's clipboard (std/window, M445), on the first thread, which serves the
// window: `what` 1 puts the text on it (1: done); 0 gives a job, already ended, with
// the text on it as bytes; 2 one with the picture on it as a PNG file ("" for none).
// 0: there is no window.
extern "C" int64_t host_window_clipboard(Ref text, int64_t what) {
#ifdef __APPLE__
  if (!windowOpen) return 0;
  MacClip clip{what == 1 ? textOf(text) : std::string(), what == 1, what == 2};
  dispatch_sync_f(dispatch_get_main_queue(), &clip, macClipboard);
  if (clip.put) return 1;
  Worker &me = self();
  int64_t id = nextJob++;
  Job *job = new Job();
  job->hasBytes = true;
  job->bytes = clip.text;
  job->finished = true;
  me.jobs[id] = job;
  return id;
#else
  return 0;
#endif
}

// A job that ends with the next event as its number.
extern "C" int64_t host_window_event_start() {
  return startJob([](Job &job) {
    std::unique_lock<std::mutex> lock(windowLock);
    windowChange.wait(lock, [] { return !windowEvents.empty(); });
    job.number = windowEvents.front();
    windowEvents.pop_front();
  });
}

// --- sound (std/audio) ---
//
// An output, of which a program may have several at once (M600; the system mixes them): samples
// (16-bit, channels interleaved) go into a ring of floats that the system's audio thread
// empties. That thread only copies from the ring, or silence, and counts: it takes no lock
// and allocates nothing, so a busy program does not make the sound crackle. The program's side writes through a job that waits for
// room, so a program awaits the sound instead of sleeping.
//
// macOS: the default output unit (AudioToolbox, loaded with dlopen like TLS); it follows
// the system's default device, so headphones plugged in take the sound, and converts
// the program's rate to the device's. LANG_AUDIO=null: no device, a thread takes the
// samples in real time (tests, machines without sound).
struct AudioRing {
  std::vector<float> data;               // frames * channels, frames a power of two
  uint64_t frames = 0;
  int channels = 2;
  int rate = 44100;
  std::atomic<uint64_t> written{0};      // frames ever written (the program's side)
  std::atomic<uint64_t> taken{0};        // frames ever taken (the audio thread's side)
  std::atomic<uint64_t> dropTo{0};       // flush: the audio thread skips to here
  std::atomic<bool> flushed{false};      // a flush the audio thread has not seen yet
  std::atomic<uint64_t> played{0};       // frames of sound played since the last flush
  std::atomic<uint64_t> underruns{0};    // times the ring ran dry while playing
  std::atomic<bool> paused{false};
  std::atomic<float> volume{1.0f};
  std::atomic<bool> closing{false};
};

struct AudioOutput {
  AudioRing ring;
  std::mutex writing;                    // held by the job that writes, and to close
  std::mutex adding;                     // held for one step of a write, and to flush
  uint64_t flushes = 0;                  // under `adding`: a write from before a flush stops
  std::thread fake;                      // LANG_AUDIO=null: what takes the samples
#ifdef __APPLE__
  AudioComponentInstance unit = nullptr;
#endif
};

// The open outputs by number. Never freed: a program may end while they play.
static std::mutex audioLock;
static auto &audioOutputs = *new std::map<int64_t, std::shared_ptr<AudioOutput>>();
static int64_t nextAudio = 1;
// More than this at once is a program that forgets to close them.
static const size_t mostAudio = 64;

static std::shared_ptr<AudioOutput> audioOf(int64_t id) {
  std::lock_guard<std::mutex> lock(audioLock);
  auto found = audioOutputs.find(id);
  return found == audioOutputs.end() ? nullptr : found->second;
}

#ifdef __APPLE__
struct AppleAudio {
  bool loaded = false;
  AudioComponent (*findNext)(AudioComponent, const AudioComponentDescription *);
  OSStatus (*instanceNew)(AudioComponent, AudioComponentInstance *);
  OSStatus (*instanceDispose)(AudioComponentInstance);
  OSStatus (*setProperty)(AudioUnit, AudioUnitPropertyID, AudioUnitScope, AudioUnitElement, const void *, UInt32);
  OSStatus (*initialize)(AudioUnit);
  OSStatus (*uninitialize)(AudioUnit);
  OSStatus (*start)(AudioUnit);
  OSStatus (*stop)(AudioUnit);
};
static AppleAudio appleAudio;
#endif

// Fills out with count frames from the ring (the audio thread).
static void audioFill(AudioRing *ring, float *out, uint64_t count) {
  int ch = ring->channels;
  uint64_t from = ring->taken.load(std::memory_order_relaxed);
  if (ring->flushed.exchange(false, std::memory_order_acq_rel)) {
    from = std::max(from, ring->dropTo.load(std::memory_order_acquire));   // after `flushed`: the place of this flush
    ring->played.store(0, std::memory_order_relaxed);
  }
  uint64_t have = ring->written.load(std::memory_order_acquire) - from;
  uint64_t give = ring->paused.load(std::memory_order_relaxed) ? 0 : std::min(have, count);
  float volume = ring->volume.load(std::memory_order_relaxed);
  for (uint64_t i = 0; i < give; i++) {
    const float *frame = &ring->data[((from + i) & (ring->frames - 1)) * ch];
    for (int c = 0; c < ch; c++) out[i * ch + c] = frame[c] * volume;
  }
  std::memset(out + give * ch, 0, (count - give) * ch * sizeof(float));
  if (give < count && have > 0 && !ring->paused.load(std::memory_order_relaxed)) ring->underruns.fetch_add(1, std::memory_order_relaxed);
  ring->taken.store(from + give, std::memory_order_release);
  ring->played.fetch_add(give, std::memory_order_relaxed);
}

#ifdef __APPLE__
static OSStatus audioRender(void *context, AudioUnitRenderActionFlags *, const AudioTimeStamp *, UInt32, UInt32 count, AudioBufferList *buffers) {
  audioFill((AudioRing *)context, (float *)buffers->mBuffers[0].mData, count);
  return noErr;
}

#define audioSymbol(name, out) ((out = (decltype(out))dlsym(library, name)) != nullptr)

static bool loadAudio() {
  static std::mutex loading;             // actors may open outputs at the same time
  std::lock_guard<std::mutex> lock(loading);
  if (appleAudio.loaded) return true;
  void *library = dlopen("/System/Library/Frameworks/AudioToolbox.framework/AudioToolbox", RTLD_LAZY | RTLD_LOCAL);
  if (!library) return false;
  appleAudio.loaded = audioSymbol("AudioComponentFindNext", appleAudio.findNext)
    && audioSymbol("AudioComponentInstanceNew", appleAudio.instanceNew)
    && audioSymbol("AudioComponentInstanceDispose", appleAudio.instanceDispose)
    && audioSymbol("AudioUnitSetProperty", appleAudio.setProperty)
    && audioSymbol("AudioUnitInitialize", appleAudio.initialize)
    && audioSymbol("AudioUnitUninitialize", appleAudio.uninitialize)
    && audioSymbol("AudioOutputUnitStart", appleAudio.start)
    && audioSymbol("AudioOutputUnitStop", appleAudio.stop);
  return appleAudio.loaded;
}

static bool openDevice(AudioOutput &output) {
  AudioRing *ring = &output.ring;
  AudioComponentInstance &audioUnit = output.unit;
  if (!loadAudio()) return false;
  AudioComponentDescription wanted = {};
  wanted.componentType = kAudioUnitType_Output;
  wanted.componentSubType = kAudioUnitSubType_DefaultOutput;
  wanted.componentManufacturer = kAudioUnitManufacturer_Apple;
  AudioComponent found = appleAudio.findNext(nullptr, &wanted);
  if (!found || appleAudio.instanceNew(found, &audioUnit) != noErr) return false;
  AudioStreamBasicDescription format = {};
  format.mSampleRate = ring->rate;
  format.mFormatID = kAudioFormatLinearPCM;
  format.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  format.mChannelsPerFrame = ring->channels;
  format.mFramesPerPacket = 1;
  format.mBitsPerChannel = 32;
  format.mBytesPerFrame = format.mBytesPerPacket = 4 * ring->channels;
  AURenderCallbackStruct callback = {audioRender, ring};
  bool ok = appleAudio.setProperty(audioUnit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &format, sizeof format) == noErr
    && appleAudio.setProperty(audioUnit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &callback, sizeof callback) == noErr
    && appleAudio.initialize(audioUnit) == noErr
    && appleAudio.start(audioUnit) == noErr;
  if (!ok) {
    appleAudio.instanceDispose(audioUnit);
    audioUnit = nullptr;
  }
  return ok;
}
#endif

// Opens an output for samples at this rate with this many channels (1 or 2). Its number, or 0
// when there is no sound device or too many are open.
extern "C" int64_t host_audio_open(int64_t rate, int64_t channels) {
  if (rate < 8000 || rate > 192000 || channels < 1 || channels > 2) return 0;
  {
    std::lock_guard<std::mutex> lock(audioLock);
    if (audioOutputs.size() >= mostAudio) return 0;
  }
  auto output = std::make_shared<AudioOutput>();
  AudioRing *ring = &output->ring;
  ring->rate = (int)rate;
  ring->channels = (int)channels;
  ring->frames = 1;
  while (ring->frames < (uint64_t)rate / 2) ring->frames <<= 1;   // half a second or a bit more
  ring->data.assign(ring->frames * channels, 0.0f);
  const char *wanted = getenv("LANG_AUDIO");
  if (wanted && std::string(wanted) == "null") {
    output->fake = std::thread([ring] {
      std::vector<float> sink(ring->rate / 100 * ring->channels);
      auto next = std::chrono::steady_clock::now();
      while (!ring->closing) {
        audioFill(ring, sink.data(), ring->rate / 100);
        next += std::chrono::milliseconds(10);
        std::this_thread::sleep_until(next);
      }
    });
  } else {
#ifdef __APPLE__
    if (!openDevice(*output)) return 0;
#else
    return 0;
#endif
  }
  std::lock_guard<std::mutex> lock(audioLock);
  int64_t id = nextAudio++;
  audioOutputs[id] = output;
  return id;
}

static void closeAudio(int64_t id) {
  std::shared_ptr<AudioOutput> output;
  {
    std::lock_guard<std::mutex> lock(audioLock);
    auto found = audioOutputs.find(id);
    if (found == audioOutputs.end()) return;
    output = found->second;
    audioOutputs.erase(found);
  }
  output->ring.closing = true;           // a write waiting for room gives up and lets go of the lock
  std::lock_guard<std::mutex> lock(output->writing);
#ifdef __APPLE__
  if (output->unit) {
    appleAudio.stop(output->unit);
    appleAudio.uninitialize(output->unit);
    appleAudio.instanceDispose(output->unit);
    output->unit = nullptr;
  }
#endif
  if (output->fake.joinable()) output->fake.join();
}

// A job that puts the samples (16-bit signed, little-endian, channels interleaved) into the
// output with this number, waiting for room; it ends with the number of frames written (fewer when the
// output was closed or flushed meanwhile, -1 when it is not open).
extern "C" int64_t host_audio_write_start(int64_t id, Ref samples) {
  std::string bytes = textOf(samples);
  auto output = audioOf(id);
  uint64_t flushes = 0;
  if (output) {
    std::lock_guard<std::mutex> lock(output->adding);
    flushes = output->flushes;
  }
  return startJob([bytes, output, flushes](Job &job) {
    if (!output) {
      job.number = -1;
      return;
    }
    std::lock_guard<std::mutex> lock(output->writing);
    AudioRing *ring = &output->ring;
    int ch = ring->channels;
    uint64_t count = bytes.size() / (2 * ch), done = 0;
    const uint8_t *from = (const uint8_t *)bytes.data();
    while (done < count && !ring->closing) {
      std::unique_lock<std::mutex> adding(output->adding);
      if (output->flushes != flushes) break;
      uint64_t at = ring->written.load(std::memory_order_relaxed);
      uint64_t room = ring->frames - (at - ring->taken.load(std::memory_order_acquire));
      if (room == 0) {
        adding.unlock();
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
        continue;
      }
      uint64_t step = std::min(room, count - done);
      for (uint64_t i = 0; i < step; i++) {
        float *frame = &ring->data[((at + i) & (ring->frames - 1)) * ch];
        const uint8_t *sample = from + (done + i) * ch * 2;
        for (int c = 0; c < ch; c++) frame[c] = (float)(int16_t)(sample[2 * c] | (sample[2 * c + 1] << 8)) / 32768.0f;
      }
      ring->written.store(at + step, std::memory_order_release);
      done += step;
    }
    job.number = (int64_t)done;
  });
}

// What the program says to the output with this number and asks it:
//   0 pause, 1 play, 2 volume (value in thousandths), 3 flush (what is waiting is dropped,
//   also in writes under way; the count of played frames starts again), 4 close;
//   10 frames played since the last flush, 11 frames waiting, 12 times it ran dry, 13 the rate.
// -1 when it is not open.
extern "C" int64_t host_audio_control(int64_t id, int64_t what, int64_t value) {
  if (what == 4) {
    closeAudio(id);
    return 0;
  }
  auto output = audioOf(id);
  if (!output) return -1;
  AudioRing *ring = &output->ring;
  switch (what) {
    case 0: ring->paused = true; return 0;
    case 1: ring->paused = false; return 0;
    case 2: ring->volume = (float)std::clamp(value, (int64_t)0, (int64_t)1000) / 1000.0f; return 0;
    case 3: {
      std::lock_guard<std::mutex> lock(output->adding);
      output->flushes++;
      ring->dropTo.store(ring->written.load(std::memory_order_acquire), std::memory_order_release);
      ring->flushed.store(true, std::memory_order_release);
      return 0;
    }
    case 10: return ring->flushed ? 0 : (int64_t)ring->played.load(std::memory_order_relaxed);
    case 11: return (int64_t)(ring->written.load() - std::max(ring->taken.load(), ring->dropTo.load()));
    case 12: return (int64_t)ring->underruns.load(std::memory_order_relaxed);
    case 13: return ring->rate;
  }
  return -1;
}

// A memory access fault. Compiled programs make only one kind, a stack overflow: an
// access just below the stack pointer. Any other (code made by std/jit, a bug in this
// runtime) is told as what it is, with the address and the instruction, rather than
// passed off as an overflow.
static void onFault(int, siginfo_t *info, void *context) {
  uintptr_t addr = (uintptr_t)info->si_addr;
  uintptr_t sp = 0, pc = 0;
#if defined(__APPLE__) && defined(__aarch64__)
  ucontext_t *uc = (ucontext_t *)context;
  sp = (uintptr_t)uc->uc_mcontext->__ss.__sp;
  pc = (uintptr_t)uc->uc_mcontext->__ss.__pc;
#else
  (void)context;
#endif
  bool overflow = sp == 0 || (addr <= sp + 65536 && sp - addr < (1u << 20)) || (addr < sp && sp - addr < (1u << 20));
  char text[160];
  int length = overflow ? snprintf(text, sizeof text, "panic: stack overflow (recursion too deep)\n")
                        : snprintf(text, sizeof text, "panic: memory fault at 0x%lx (pc 0x%lx, sp 0x%lx)\n", (unsigned long)addr, (unsigned long)pc, (unsigned long)sp);
  fflush(stdout);
  write(1, text, (size_t)length);
  write(2, text, (size_t)length);
  restoreTerminal();
  _exit(1);
}

// Program thread: a stack of stackSize bytes at an address divisible by stackSize
// (large, because the compiler recurses deeply), with zeroed thread state
// at the start.
static bool startThread(pthread_t *thread, void *(*body)(void *), void *arg) {
  char *region = (char *)mmap(nullptr, 2 * stackSize, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
  if (region == MAP_FAILED) return false;
  char *stack = (char *)(((uintptr_t)region + stackSize - 1) & ~(uintptr_t)(stackSize - 1));
  if (stack > region) munmap(region, (size_t)(stack - region));
  char *end = region + 2 * stackSize;
  if (end > stack + stackSize) munmap(stack + stackSize, (size_t)(end - (stack + stackSize)));
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setstack(&attr, stack, stackSize);
  return pthread_create(thread, &attr, body, arg) == 0;
}

int main(int argc, char **argv) {
#ifdef __APPLE__
  // Started by endChildWithThis: only to wait for a child or the program that started it.
  if (argc == 4 && strcmp(argv[1], watcherWord) == 0) watchChild((pid_t)atoi(argv[2]), (pid_t)atoi(argv[3]));
#endif
  // Without MAP_FIXED: if the address were taken, an error is better than overwriting other memory.
#ifdef LANG_HEAP_AT
  const int fixed = MAP_FIXED;
#else
  const int fixed = 0;
#endif
  if (mmap(heap, heapSize, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON | MAP_NORESERVE | fixed, -1, 0) != heap) {
    fprintf(stderr, "failed to reserve program memory at the fixed address\n");
    return 2;
  }
  // Without a limit, a program that takes memory endlessly would fill the whole swap
  // before the system stopped it.
  uint64_t physical = (uint64_t)sysconf(_SC_PHYS_PAGES) * (uint64_t)sysconf(_SC_PAGESIZE);
  if (physical >= (16u << 20) && physical < heapSize) heapLimit = physical;
#ifndef LANG_MANY
  if (const char *text = getenv("LANG_HEAP_MB")) {
    uint64_t wanted = (uint64_t)atoll(text) << 20;
    if (wanted >= (16u << 20) && wanted < heapSize) heapLimit = wanted;
  }
#endif
  struct sigaction action = {};
  action.sa_sigaction = onFault;
  action.sa_flags = SA_ONSTACK | SA_SIGINFO;
  sigaction(SIGSEGV, &action, nullptr);
  sigaction(SIGBUS, &action, nullptr);
  signal(SIGUSR1, heapReport);
  programArgc = argc;
  programArgv = argv;
  endWithParent();
#ifndef LANG_MANY
  enterSandbox();
#endif
  Args args = {argc, argv, 0};
  pthread_t thread;
  if (!startThread(&thread, run, &args)) {
    fprintf(stderr, "failed to start the program thread\n");
    return 2;
  }
  serveProgram();
  pthread_join(thread, nullptr);
  // No process cleanup: worker threads may still be running.
  fflush(stdout);
  reportCopies();
  restoreTerminal();
  _exit(args.code);
}
