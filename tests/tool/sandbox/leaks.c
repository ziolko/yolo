// What a tool's process could learn of the rest of the computer, under the profile taken from
// runtime/runtime.cpp (PROFILE, tests/tool/test.js): run with a file and a process id. Each line
// must say "denied"; the last one, for the system's libraries, "ALLOWED".
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/sysctl.h>
int sandbox_init(const char *profile, uint64_t flags, char **error);
#include "profile.h"
static void say(const char *what, int works) { printf("%s: %s\n", what, works ? "ALLOWED" : "denied"); }
int main(int count, char **args) {
  char *error = NULL;
  if (count < 3 || sandbox_init(toolProfile, 0, &error) != 0) { printf("no sandbox: %s\n", error ? error : ""); return 1; }
  static char room[1 << 20];
  size_t size = sizeof room;
  int all[3] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL}, line[3] = {CTL_KERN, KERN_PROCARGS2, atoi(args[2])};
  say("that a file exists", access(args[1], F_OK) == 0);
  say("the processes", sysctl(all, 3, NULL, &size, NULL, 0) == 0);
  size = sizeof room;
  say("a command line", sysctl(line, 3, room, &size, NULL, 0) == 0);
  size = sizeof room;
  say("the processor", sysctlbyname("hw.ncpu", room, &size, NULL, 0) == 0);
  return 0;
}
