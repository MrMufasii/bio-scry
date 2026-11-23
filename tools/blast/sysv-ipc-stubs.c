/* System V shared memory and semaphores (and DNS queries, below), used only by the NCBI toolkit's network
 * load-balancer client (connect/ncbi_lbsm_ipc.c), which local BLAST searches do
 * not use. Emscripten has no System V IPC: every call fails with ENOSYS, as on a
 * system without it, and the toolkit falls back as it does there. */
#include <errno.h>
#include <stddef.h>
#include <sys/types.h>

struct sembuf;
struct shmid_ds;

int shmget(key_t key, size_t size, int flags) { (void)key; (void)size; (void)flags; errno = ENOSYS; return -1; }
void *shmat(int id, const void *addr, int flags) { (void)id; (void)addr; (void)flags; errno = ENOSYS; return (void *)-1; }
int shmdt(const void *addr) { (void)addr; errno = ENOSYS; return -1; }
int shmctl(int id, int cmd, struct shmid_ds *buf) { (void)id; (void)cmd; (void)buf; errno = ENOSYS; return -1; }
int semget(key_t key, int n, int flags) { (void)key; (void)n; (void)flags; errno = ENOSYS; return -1; }
int semop(int id, struct sembuf *ops, size_t n) { (void)id; (void)ops; (void)n; errno = ENOSYS; return -1; }
int semctl(int id, int num, int cmd, ...) { (void)id; (void)num; (void)cmd; errno = ENOSYS; return -1; }

/* DNS resolver queries (connect/ncbi_lbdns.c, the same load-balancer client):
 * not available in WebAssembly either. */
int res_query(const char *name, int cls, int type, unsigned char *answer, int len) {
    (void)name; (void)cls; (void)type; (void)answer; (void)len; errno = ENOSYS; return -1;
}
