/* Persistent T3000 controller engine around T3000's own interpreter (decode.c, pin e2cc801d).
   Used by the BAS Wire Sheet virtual controller: 16 program slots share the controller's OUT/IN/VAR tables,
   like a real T3 panel. Line protocol on stdin/stdout (values are the controller's x1000 fixed point):
     load S HEX            program slot S (1-16) gets this byte code; it restarts (just_load) on its next scan
     unload S              slot S stops running
     set K N RAW           K = OUT|IN|VAR, N 1-based
     man K N 0|1           a point in manual keeps its value: program writes to it are ignored (as on the panel)
     clock Y MO D H MI S DOW DOY   real-time clock for TIME/DOW/DOY functions
     tick DT               every loaded slot runs once; DT = milliseconds since the previous scan
     dump                  OUT/IN/VAR raw values and the points written since the last dump
     code S                slot S byte code as hex (timer and local state live inside the code, as in firmware)
   Every command answers with one or more lines ending in "." */
#include <windows.h>
#include <cctype>
#include <cmath>
#include <cstring>
#include "vm_shim.h"
#include "vm_prelude.inc"
#include "vm_globals.inc"
extern "C" { S32_T vm_value_global = 0; S32_T vm_v_global = 0; }
static S32_T g_out[64], g_in[64], g_var[128];
static unsigned char g_man[3][128], g_written[3][128];
static U8_T g_code[16][2100];
static int g_len[16], g_loaded[16], g_first[16];
static unsigned long g_time_ms = 0;
static S32_T *slot(int t, int n) {
  if (n < 0) return nullptr;
  if (t == 0 && n < 64) return &g_out[n];
  if (t == 1 && n < 64) return &g_in[n];
  if (t == 2 && n < 128) return &g_var[n];
  return nullptr;
}
extern "C" S16_T get_point_value(VM_Point *p, S32_T *v) { S32_T *s = slot(p->point_type - 1, p->number); if (!s) return -1; *v = *s; return 0; }
extern "C" S16_T put_point_value(VM_Point *p, S32_T *v, S16_T, S16_T) {
  int t = p->point_type - 1; S32_T *s = slot(t, p->number); if (!s) return -1;
  if (t == 1) return 0;                 /* a program cannot drive a physical input */
  if (!g_man[t][p->number]) { *s = *v; g_written[t][p->number] = 1; }
  return 0;
}
extern "C" S16_T put_net_point_value(VM_Point_Net *, S32_T *, S16_T, S16_T, U8_T) { return -1; }
extern "C" S16_T get_net_point_value(VM_Point_Net *, S32_T *, U8_T, U8_T) { return -1; }
extern "C" S16_T generatealarm(S8_T *, S16_T, S16_T, S16_T, S8_T, S8_T, S8_T *, S8_T) { return 0; }
extern "C" void generate_program_alarm(U8_T, U8_T) {}
extern "C" void Set_icon_config(U8_T) {}
extern "C" void send_rs232_command(void) {}
extern "C" U8_T Get_Mini_Type(void) { return 0; }
static int kind(const char *k) { return !strcmp(k, "OUT") ? 0 : !strcmp(k, "IN") ? 1 : !strcmp(k, "VAR") ? 2 : -1; }
static void done(void) { puts("."); fflush(stdout); }
static char line[8192];
int main(void) {
  char k[8]; int s, n, dt, man; long raw;
  int y, mo, d, h, mi, sec, dow, doy;
  while (fgets(line, sizeof line, stdin)) {
    if (!strncmp(line, "load ", 5)) {
      char *hex = nullptr; s = (int)strtol(line + 5, &hex, 10);
      if (s < 1 || s > 16 || !hex) { puts("err bad slot"); done(); continue; }
      while (*hex == ' ') hex++;
      int len = 0; unsigned b; memset(g_code[s - 1], 0, sizeof g_code[0]);
      while (len < 2000 && isxdigit((unsigned char)hex[0]) && isxdigit((unsigned char)hex[1]) && sscanf(hex, "%2x", &b) == 1) { g_code[s - 1][len++] = (U8_T)b; hex += 2; }
      g_len[s - 1] = len; g_loaded[s - 1] = len > 0; g_first[s - 1] = 1; printf("ok %d\n", len); done();
    } else if (sscanf(line, "unload %d", &s) == 1) {
      if (s >= 1 && s <= 16) g_loaded[s - 1] = 0; done();
    } else if (sscanf(line, "set %7s %d %ld", k, &n, &raw) == 3) {
      S32_T *p = slot(kind(k), n - 1); if (!p) puts("err bad point"); else *p = (S32_T)raw; done();
    } else if (sscanf(line, "man %7s %d %d", k, &n, &man) == 3) {
      int t = kind(k); if (t < 0 || !slot(t, n - 1)) puts("err bad point"); else g_man[t][n - 1] = man ? 1 : 0; done();
    } else if (sscanf(line, "clock %d %d %d %d %d %d %d %d", &y, &mo, &d, &h, &mi, &sec, &dow, &doy) == 8) {
      Rtc.Clk.year = (U8_T)(y % 100); Rtc.Clk.mon = (U8_T)mo; Rtc.Clk.day = (U8_T)d; Rtc.Clk.hour = (U8_T)h; Rtc.Clk.min = (U8_T)mi;
      Rtc.Clk.sec = (U8_T)sec; Rtc.Clk.week = (U8_T)dow; Rtc.Clk.day_of_year = (U16_T)doy; done();
    } else if (sscanf(line, "tick %d", &dt) == 1) {
      g_time_ms += (unsigned long)dt; system_timer = g_time_ms / 10;
      for (int i = 0; i < 16; i++) {
        if (!g_loaded[i]) continue;
        miliseclast_cur = g_first[i] ? 0 : (U32_T)dt; just_load = g_first[i] ? 1 : 0; g_first[i] = 0;
        index_stack = vm_stack; memset(vm_stack, 0, sizeof vm_stack); cond = 0; op1 = op2 = 0;
        alarm_flag = new_alarm_flag = 0; ind_alarm_panel = 0; prog = g_code[i];
        S16_T r = exec_program((S16_T)i, g_code[i]);
        if (r == -1) printf("err %d\n", i + 1);
      }
      done();
    } else if (!strncmp(line, "dump", 4)) {
      static const char *nm[] = {"OUT", "IN", "VAR"}; static const int cnt[] = {64, 64, 128};
      for (int t = 0; t < 3; t++) {
        printf("%s", nm[t]); for (int i = 0; i < cnt[t]; i++) printf(" %ld", (long)*slot(t, i)); printf("\n");
        printf("W%s", nm[t]); for (int i = 0; i < cnt[t]; i++) if (g_written[t][i]) { printf(" %d", i + 1); g_written[t][i] = 0; } printf("\n");
      }
      done();
    } else if (sscanf(line, "code %d", &s) == 1) {
      if (s < 1 || s > 16) puts("err bad slot"); else { for (int i = 0; i < 2000; i++) printf("%02x", g_code[s - 1][i]); printf("\n"); }
      done();
    } else {
      puts("err unknown command"); done();
    }
  }
  return 0;
}
