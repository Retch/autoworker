#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <sys/pidfd.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile sig_atomic_t namespace_init;

static void stop_namespace(int signal_number)
{
    (void)signal_number;
    if (namespace_init > 0) kill(namespace_init, SIGKILL);
}

static int run_in_namespace(char **command, const sigset_t *original_mask)
{
    close(3); // Worker stop pipe must remain accessible only to the outer supervisor.
    pid_t agent = fork();
    if (agent < 0) return 126;
    if (agent == 0) {
        if (sigprocmask(SIG_SETMASK, original_mask, NULL) < 0) _exit(126);
        umask(0077);
        execv(command[0], command);
        perror("Autoworker ACP exec");
        _exit(126);
    }

    // Namespace PID 1 reaps orphaned children and exits when the ACP command finishes.
    for (;;) {
        int status;
        pid_t child = waitpid(-1, &status, 0);
        if (child == agent) return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
        if (child < 0 && errno != EINTR) return 126;
    }
}

int main(int argc, char **argv)
{
    sigset_t blocked, original_mask;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGTERM);
    struct sigaction action = { .sa_handler = stop_namespace };
    sigemptyset(&action.sa_mask);
    pid_t owner = getppid();
    if (argc < 2 || getuid() != 0 || geteuid() != 0 || owner == 0 ||
        sigprocmask(SIG_BLOCK, &blocked, &original_mask) < 0 ||
        sigaction(SIGTERM, &action, NULL) < 0 ||
        prctl(PR_SET_PDEATHSIG, SIGTERM, 0, 0, 0) < 0 || getppid() != owner ||
        unshare(CLONE_NEWPID) < 0) {
        fputs("Autoworker could not create the ACP PID namespace.\n", stderr);
        return 126;
    }

    pid_t init = fork();
    if (init < 0) return 126;
    if (init == 0) _exit(run_in_namespace(&argv[1], &original_mask));
    namespace_init = init;
    if (sigprocmask(SIG_SETMASK, &original_mask, NULL) < 0) {
        kill(init, SIGKILL);
    }

    int init_fd = pidfd_open(init, 0);
    if (init_fd >= 0) {
        struct pollfd events[] = {
            { .fd = 3, .events = POLLIN },
            { .fd = init_fd, .events = POLLIN },
        };
        int ready;
        do {
            ready = poll(events, sizeof(events) / sizeof(events[0]), -1);
        } while (ready < 0 && errno == EINTR);
        if (ready < 0 || events[0].revents) kill(init, SIGKILL);
        close(init_fd);
    } else {
        kill(init, SIGKILL);
    }

    // Keep PID 1 unreaped until after the signal handler is disarmed, to prevent PID reuse.
    siginfo_t info;
    while (waitid(P_PID, (id_t)init, &info, WEXITED | WNOWAIT) < 0) {
        if (errno != EINTR) return 125;
    }
    namespace_init = 0;
    int status;
    while (waitpid(init, &status, 0) < 0) {
        if (errno != EINTR) return 125;
    }
    if (init_fd < 0) return 126;
    // Reserve 125 for supervisor failure, never for a contained process's exit.
    if (WIFEXITED(status) && WEXITSTATUS(status) == 126) return 126;
    return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : 1;
}
