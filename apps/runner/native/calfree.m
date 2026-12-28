// calfree: Apple Calendar busy times for the gatekeeper (.specs/ai-account.md
// "Gatekeeper"). Prints start and end seconds only: no title, person, place
// or note ever leaves this process. Built by the runner with clang, with
// calfree.plist embedded (the Calendar usage text TCC shows).
//
//   calfree status              notDetermined | denied | restricted | full | writeOnly
//   calfree request             asks once (a macOS dialog); the person runs it
//   calfree busy <from> <to>    [[start,end],...] in epoch seconds; exit 3 if not allowed
//
// It re-runs itself disclaimed, so macOS asks about (and remembers) calfree,
// not whatever started it (a LaunchAgent's node, a terminal).

#import <EventKit/EventKit.h>
#import <Foundation/Foundation.h>
#include <mach-o/dyld.h>
#include <spawn.h>
#include <sys/wait.h>

extern char **environ;
extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attrs, int disclaim) __attribute__((weak_import));

static int runDisclaimed(char **argv) {
  char path[PATH_MAX];
  uint32_t size = sizeof(path);
  if (_NSGetExecutablePath(path, &size) != 0) return 70;
  setenv("CALFREE_DISCLAIMED", "1", 1);
  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  responsibility_spawnattrs_setdisclaim(&attr, 1);
  pid_t pid;
  if (posix_spawn(&pid, path, NULL, &attr, argv, environ) != 0) return 70;
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) return 70;
  return WIFEXITED(status) ? WEXITSTATUS(status) : 70;
}

static const char *statusName(EKAuthorizationStatus s) {
  switch (s) {
    case EKAuthorizationStatusNotDetermined: return "notDetermined";
    case EKAuthorizationStatusRestricted: return "restricted";
    case EKAuthorizationStatusDenied: return "denied";
    case EKAuthorizationStatusFullAccess: return "full";
    case EKAuthorizationStatusWriteOnly: return "writeOnly";
  }
  return "unknown";
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (!getenv("CALFREE_DISCLAIMED") && responsibility_spawnattrs_setdisclaim) return runDisclaimed(argv);
    const char *mode = argc > 1 ? argv[1] : "";
    EKAuthorizationStatus status = [EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent];
    if (strcmp(mode, "status") == 0) {
      printf("%s\n", statusName(status));
      return 0;
    }
    EKEventStore *store = [[EKEventStore alloc] init];
    if (strcmp(mode, "request") == 0) {
      dispatch_semaphore_t done = dispatch_semaphore_create(0);
      __block BOOL granted = NO;
      [store requestFullAccessToEventsWithCompletion:^(BOOL ok, NSError *error) {
        granted = ok;
        dispatch_semaphore_signal(done);
      }];
      dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_SEC));
      printf("%s\n", granted ? "full" : "denied");
      return granted ? 0 : 3;
    }
    if (strcmp(mode, "busy") == 0 && argc == 4) {
      if (status != EKAuthorizationStatusFullAccess) {
        fprintf(stderr, "%s\n", statusName(status));
        return 3;
      }
      NSDate *from = [NSDate dateWithTimeIntervalSince1970:atof(argv[2])];
      NSDate *to = [NSDate dateWithTimeIntervalSince1970:atof(argv[3])];
      NSPredicate *range = [store predicateForEventsWithStartDate:from endDate:to calendars:nil];
      NSMutableArray *out = [NSMutableArray array];
      for (EKEvent *e in [store eventsMatchingPredicate:range]) {
        // All-day items (birthdays, holidays) and "free" or cancelled ones
        // do not make the person busy.
        if (e.allDay || e.availability == EKEventAvailabilityFree || e.status == EKEventStatusCanceled) continue;
        [out addObject:@[ @(floor(e.startDate.timeIntervalSince1970)), @(ceil(e.endDate.timeIntervalSince1970)) ]];
      }
      NSData *json = [NSJSONSerialization dataWithJSONObject:out options:0 error:nil];
      fwrite(json.bytes, 1, json.length, stdout);
      printf("\n");
      return 0;
    }
    fprintf(stderr, "usage: calfree status | request | busy <from> <to>\n");
    return 64;
  }
}
