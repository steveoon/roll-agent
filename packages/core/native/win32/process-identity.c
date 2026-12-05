/*
 * Minimal zero-CRT Win32 Node-API (v3) addon for reading OS-owned process creation ticks.
 *
 * Returns the exact same UTC 100ns tick count as .NET's
 * `[System.Diagnostics.Process]::GetProcessById(pid).StartTime.ToUniversalTime().Ticks`
 * so `pst-v2` and `pst-v1` tokens are bit-for-bit identical across native and PowerShell readers.
 *
 * Only imports KERNEL32.dll. Node-API symbols are resolved dynamically from the host executable
 * (node.exe or node.dll in Electron) so no node.lib or Node-version-specific linkage is required.
 */

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include <stddef.h>
#include <stdint.h>
#include <windows.h>

typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);

typedef enum {
  napi_ok = 0
} napi_status;

typedef enum {
  napi_undefined = 0,
  napi_null = 1,
  napi_boolean = 2,
  napi_number = 3
} napi_valuetype;

typedef napi_status (*napi_get_undefined_fn)(napi_env env, napi_value* result);
typedef napi_status (*napi_get_cb_info_fn)(
    napi_env env,
    napi_callback_info cbinfo,
    size_t* argc,
    napi_value* argv,
    napi_value* this_arg,
    void** data);
typedef napi_status (*napi_typeof_fn)(napi_env env, napi_value value, napi_valuetype* result);
typedef napi_status (*napi_get_value_double_fn)(napi_env env, napi_value value, double* result);
typedef napi_status (*napi_create_string_utf8_fn)(
    napi_env env,
    const char* str,
    size_t length,
    napi_value* result);
typedef napi_status (*napi_create_function_fn)(
    napi_env env,
    const char* utf8name,
    size_t length,
    napi_callback cb,
    void* data,
    napi_value* result);
typedef napi_status (*napi_set_named_property_fn)(
    napi_env env,
    napi_value object,
    const char* utf8name,
    napi_value value);

typedef struct {
  napi_get_undefined_fn get_undefined;
  napi_get_cb_info_fn get_cb_info;
  napi_typeof_fn get_typeof;
  napi_get_value_double_fn get_value_double;
  napi_create_string_utf8_fn create_string_utf8;
  napi_create_function_fn create_function;
  napi_set_named_property_fn set_named_property;
} NapiApiTable;

static INIT_ONCE g_napi_init_once = INIT_ONCE_STATIC_INIT;
static NapiApiTable g_napi;
static int g_napi_ready = 0;

static HMODULE find_napi_host_module(void) {
  HMODULE mod = GetModuleHandleW(NULL);
  if (mod != NULL && GetProcAddress(mod, "napi_create_function") != NULL) {
    return mod;
  }
  mod = GetModuleHandleW(L"node.dll");
  if (mod != NULL && GetProcAddress(mod, "napi_create_function") != NULL) {
    return mod;
  }
  return NULL;
}

static BOOL CALLBACK init_napi_table(PINIT_ONCE init_once, PVOID param, PVOID* context) {
  (void)init_once;
  (void)param;
  (void)context;

  HMODULE host = find_napi_host_module();
  if (host == NULL) {
    return TRUE;
  }

  g_napi.get_undefined = (napi_get_undefined_fn)(void*)GetProcAddress(host, "napi_get_undefined");
  g_napi.get_cb_info = (napi_get_cb_info_fn)(void*)GetProcAddress(host, "napi_get_cb_info");
  g_napi.get_typeof = (napi_typeof_fn)(void*)GetProcAddress(host, "napi_typeof");
  g_napi.get_value_double =
      (napi_get_value_double_fn)(void*)GetProcAddress(host, "napi_get_value_double");
  g_napi.create_string_utf8 =
      (napi_create_string_utf8_fn)(void*)GetProcAddress(host, "napi_create_string_utf8");
  g_napi.create_function =
      (napi_create_function_fn)(void*)GetProcAddress(host, "napi_create_function");
  g_napi.set_named_property =
      (napi_set_named_property_fn)(void*)GetProcAddress(host, "napi_set_named_property");

  if (g_napi.get_undefined != NULL &&
      g_napi.get_cb_info != NULL &&
      g_napi.get_typeof != NULL &&
      g_napi.get_value_double != NULL &&
      g_napi.create_string_utf8 != NULL &&
      g_napi.create_function != NULL &&
      g_napi.set_named_property != NULL) {
    g_napi_ready = 1;
  }
  return TRUE;
}

static int read_process_start_ticks_u64(DWORD pid, uint64_t* out_ticks) {
  FILETIME creation_time;
  FILETIME exit_time;
  FILETIME kernel_time;
  FILETIME user_time;
  creation_time.dwLowDateTime = 0;
  creation_time.dwHighDateTime = 0;
  exit_time.dwLowDateTime = 0;
  exit_time.dwHighDateTime = 0;
  kernel_time.dwLowDateTime = 0;
  kernel_time.dwHighDateTime = 0;
  user_time.dwLowDateTime = 0;
  user_time.dwHighDateTime = 0;

  BOOL ok = FALSE;
  if (pid == GetCurrentProcessId()) {
    ok = GetProcessTimes(GetCurrentProcess(), &creation_time, &exit_time, &kernel_time, &user_time);
  } else {
    HANDLE handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
    if (handle == NULL) {
      return 0;
    }
    ok = GetProcessTimes(handle, &creation_time, &exit_time, &kernel_time, &user_time);
    /*
     * Per Microsoft GetProcessTimes docs, lpExitTime is undefined while a process is still running.
     * Use WaitForSingleObject(handle, 0) instead: the kernel process object becomes signaled
     * (WAIT_OBJECT_0) upon termination even if another process still holds an open handle, and
     * returns WAIT_TIMEOUT only while running. Checking after GetProcessTimes proves the process
     * was alive when creation_time was read and avoids STILL_ACTIVE (259) exit-code ambiguity.
     */
    DWORD wait_status = ok ? WaitForSingleObject(handle, 0) : WAIT_FAILED;
    CloseHandle(handle);
    if (wait_status != WAIT_TIMEOUT) {
      return 0;
    }
  }

  if (!ok) {
    return 0;
  }

  uint64_t filetime =
      (((uint64_t)creation_time.dwHighDateTime) << 32) | ((uint64_t)creation_time.dwLowDateTime);
  if (filetime == 0) {
    return 0;
  }

  /*
   * Exact offset between .NET UTC DateTime epoch (0001-01-01) and Win32 FILETIME epoch (1601-01-01):
   * 584,388 days * 86,400 seconds/day * 10,000,000 ticks/second = 504,911,232,000,000,000.
   */
  static const uint64_t DOTNET_FILETIME_EPOCH_OFFSET = 504911232000000000ULL;
  static const uint64_t DOTNET_MAX_TICKS = 3155378975999999999ULL;
  if (filetime > DOTNET_MAX_TICKS - DOTNET_FILETIME_EPOCH_OFFSET) {
    return 0;
  }

  *out_ticks = filetime + DOTNET_FILETIME_EPOCH_OFFSET;
  return 1;
}

static size_t format_u64_decimal(uint64_t value, char out[24]) {
  char rev[24];
  size_t len = 0;
  do {
    rev[len++] = (char)('0' + (value % 10ULL));
    value /= 10ULL;
  } while (value > 0 && len < sizeof(rev));
  for (size_t i = 0; i < len; ++i) {
    out[i] = rev[len - 1 - i];
  }
  out[len] = '\0';
  return len;
}

static napi_value js_read_process_start_ticks(napi_env env, napi_callback_info info) {
  napi_value undef = NULL;
  if (g_napi.get_undefined(env, &undef) != napi_ok) {
    return NULL;
  }

  size_t argc = 1;
  napi_value argv[1];
  argv[0] = NULL;
  if (g_napi.get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return undef;
  }

  napi_valuetype arg_type = napi_undefined;
  if (g_napi.get_typeof(env, argv[0], &arg_type) != napi_ok || arg_type != napi_number) {
    return undef;
  }

  double pid_double = 0.0;
  if (g_napi.get_value_double(env, argv[0], &pid_double) != napi_ok) {
    return undef;
  }
  if (!(pid_double >= 1.0 && pid_double <= 4294967295.0)) {
    return undef;
  }
  DWORD pid = (DWORD)pid_double;
  if ((double)pid != pid_double) {
    return undef;
  }

  uint64_t ticks = 0;
  if (!read_process_start_ticks_u64(pid, &ticks)) {
    return undef;
  }

  char text[24];
  size_t len = format_u64_decimal(ticks, text);
  napi_value result = NULL;
  if (g_napi.create_string_utf8(env, text, len, &result) != napi_ok) {
    return undef;
  }
  return result;
}

__declspec(dllexport) int32_t node_api_module_get_api_version_v1(void) {
  return 3;
}

__declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  InitOnceExecuteOnce(&g_napi_init_once, init_napi_table, NULL, NULL);
  if (!g_napi_ready) {
    return exports;
  }

  static const char fn_name[] = "readProcessStartTicks";
  napi_value fn = NULL;
  if (g_napi.create_function(
          env, fn_name, sizeof(fn_name) - 1, js_read_process_start_ticks, NULL, &fn) != napi_ok) {
    return exports;
  }
  g_napi.set_named_property(env, exports, fn_name, fn);
  return exports;
}

BOOL WINAPI _DllMainCRTStartup(HINSTANCE instance, DWORD reason, LPVOID reserved) {
  (void)instance;
  (void)reason;
  (void)reserved;
  return TRUE;
}
