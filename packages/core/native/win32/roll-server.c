/* GUI-subsystem launcher for the current user's scheduled Node daemon. */
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0a00
#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

/* The host prefix contains only flags and a Windows file path (no embedded
   quotes). Leave the entire Node command line, including its quoting, intact. */
static PWSTR skipArgument(PWSTR p) {
  p += wcsspn(p, L" \t");
  BOOL quoted = FALSE;
  for (; *p; ++p) {
    if (*p == L'"') quoted = !quoted;
    if (!quoted && (*p == L' ' || *p == L'\t')) break;
  }
  return p + wcsspn(p, L" \t");
}

static int launch(PCWSTR node, PCWSTR command, PCWSTR logPath, DWORD retryMs) {
  SECURITY_ATTRIBUTES inherit = {sizeof(inherit), NULL, TRUE};
  const DWORD share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
  HANDLE input = CreateFileW(L"NUL", GENERIC_READ, share, &inherit, OPEN_EXISTING, 0, NULL);
  if (input == INVALID_HANDLE_VALUE) return (int)GetLastError();
  /* Missing log parent directories must not wedge the service: fall back to NUL
     so the daemon can still start and recreate its data directory. */
  HANDLE output = CreateFileW(logPath, FILE_APPEND_DATA | SYNCHRONIZE, share,
                              &inherit, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (output == INVALID_HANDLE_VALUE) {
    output = CreateFileW(L"NUL", GENERIC_WRITE, share, &inherit, OPEN_EXISTING, 0, NULL);
    if (output == INVALID_HANDLE_VALUE) {
      DWORD error = GetLastError();
      CloseHandle(input);
      return (int)error;
    }
  }

  /* Only the daemon follows the host's lifetime. Its workers have their own
     leases and must remain recoverable if the daemon unexpectedly exits. */
  HANDLE job = CreateJobObjectW(NULL, NULL);
  if (!job) {
    DWORD error = GetLastError();
    CloseHandle(output);
    CloseHandle(input);
    return (int)error;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  limits.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
    DWORD error = GetLastError();
    CloseHandle(job);
    CloseHandle(output);
    CloseHandle(input);
    return (int)error;
  }

  /* Assign at creation so stopping the task cannot strand an unowned daemon. */
  STARTUPINFOEXW startup = {0};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = input;
  startup.StartupInfo.hStdOutput = startup.StartupInfo.hStdError = output;
  HANDLE handles[] = {input, output};
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(NULL, 2, 0, &size);
  startup.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, size);
  if (!startup.lpAttributeList) {
    CloseHandle(job);
    CloseHandle(output);
    CloseHandle(input);
    return ERROR_OUTOFMEMORY;
  }
  if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 2, 0, &size)) {
    DWORD error = GetLastError();
    HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
    CloseHandle(job);
    CloseHandle(output);
    CloseHandle(input);
    return (int)error;
  }
  if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                 &job, sizeof(job), NULL, NULL) ||
      !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                 handles, sizeof(handles), NULL, NULL)) {
    DWORD error = GetLastError();
    DeleteProcThreadAttributeList(startup.lpAttributeList);
    HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
    CloseHandle(job);
    CloseHandle(output);
    CloseHandle(input);
    return (int)error;
  }

  /* Task Scheduler can report a nonzero child exit as a completed action.
     Ending the task stops the host even during Sleep. Reset the rapid-crash
     budget once the daemon stays healthy for a full stability window. */
  const ULONGLONG stableMs = retryMs > 60000 ? (ULONGLONG)retryMs : 60000ULL;
  DWORD code;
  int failures = 0;
  for (;;) {
    PROCESS_INFORMATION daemon;
    PWSTR line = _wcsdup(command);  /* CreateProcessW may change its input. */
    if (!line) {
      code = ERROR_OUTOFMEMORY;
      break;
    }
    ULONGLONG startedAt = GetTickCount64();
    if (!CreateProcessW(node, line, NULL, NULL, TRUE,
                        CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                        NULL, NULL, &startup.StartupInfo, &daemon)) {
      code = GetLastError();
      char message[96];
      int length = snprintf(message, sizeof(message), "Roll Server: CreateProcessW failed (%lu)\r\n", code);
      if (length > 0) WriteFile(output, message, (DWORD)length, NULL, NULL);
      free(line);
      break;
    }
    free(line);
    CloseHandle(daemon.hThread);
    if (WaitForSingleObject(daemon.hProcess, INFINITE) == WAIT_FAILED ||
        !GetExitCodeProcess(daemon.hProcess, &code)) {
      code = GetLastError();
      CloseHandle(daemon.hProcess);
      break;
    }
    CloseHandle(daemon.hProcess);
    if (!code || !retryMs) break;
    if (GetTickCount64() - startedAt >= stableMs) {
      failures = 1;
    } else if (++failures > 3) {
      break;
    }
    Sleep(retryMs);
  }
  DeleteProcThreadAttributeList(startup.lpAttributeList);
  HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
  CloseHandle(job);
  CloseHandle(output);
  CloseHandle(input);
  return (int)code;
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR command, int show) {
  (void)instance;
  (void)previous;
  (void)show;
  command += wcsspn(command, L" \t");
  if (!*command) return ERROR_BAD_ARGUMENTS;
  int argc;
  PWSTR *argv = CommandLineToArgvW(command, &argc);
  if (!argv) return (int)GetLastError();
  int i = 0;
  DWORD retryMs = 0;
  if (!wcsncmp(argv[0], L"--retry-ms=", 11)) {
    PWSTR end;
    retryMs = wcstoul(argv[0] + 11, &end, 10);
    if (*end || !retryMs || retryMs == INFINITE) {
      LocalFree(argv);
      return ERROR_BAD_ARGUMENTS;
    }
    ++i;
  }
  if (argc < i + 4 || wcscmp(argv[i], L"--log-file") || !*argv[i + 1] ||
      wcscmp(argv[i + 2], L"--")) {
    LocalFree(argv);
    return ERROR_BAD_ARGUMENTS;
  }

  PCWSTR node = argv[i + 3], base = node;
  for (PCWSTR p = node; *p; ++p)
    if (*p == L'\\' || *p == L'/') base = p + 1;
  if (_wcsicmp(base, L"node.exe")) {
    LocalFree(argv);
    return ERROR_BAD_ARGUMENTS;
  }
  for (int n = 0; n < i + 3; ++n) command = skipArgument(command);
  int code = launch(node, command, argv[i + 1], retryMs);
  LocalFree(argv);
  return code;
}
