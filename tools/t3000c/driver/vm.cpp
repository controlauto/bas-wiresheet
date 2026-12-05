/* Linux harness around T3000's own interpreter (decode.c, pin e2cc801d). Point values are the controller's x1000 fixed point. */
#include <windows.h>
#include <cctype>
#include <cmath>
#include "vm_shim.h"
#include "vm_prelude.inc"
#include "vm_globals.inc"
extern "C" { S32_T vm_value_global = 0; S32_T vm_v_global = 0; }
static S32_T g_out[64], g_in[64], g_var[128]; static int g_writes[3][128];
static S32_T *slot(unsigned char t, int n) { if (t == 0 && n < 64) return &g_out[n]; if (t == 1 && n < 64) return &g_in[n]; if (t == 2 && n < 128) return &g_var[n]; return nullptr; }
extern "C" S16_T get_point_value(VM_Point *p, S32_T *v) { S32_T *s = slot(p->point_type - 1, p->number); if (!s) return -1; *v = *s; return 0; }
extern "C" S16_T put_point_value(VM_Point *p, S32_T *v, S16_T, S16_T) { S32_T *s = slot(p->point_type - 1, p->number); if (!s) return -1; *s = *v; if (p->point_type - 1 < 3 && p->number < 128) g_writes[p->point_type - 1][p->number]++; return 0; }
extern "C" S16_T put_net_point_value(VM_Point_Net *point, S32_T *val_ptr, S16_T aux, S16_T prog_op, U8_T mode) { return -1; }
extern "C" S16_T get_net_point_value(VM_Point_Net *, S32_T *, U8_T, U8_T) { return -1; }
extern "C" S16_T generatealarm(S8_T *mes, S16_T prg, S16_T panel, S16_T type, S8_T alarmatall, S8_T indalarmpanel, S8_T *alarmpanel, S8_T printalarm) { return 0; }
extern "C" void generate_program_alarm(U8_T, U8_T) {}
extern "C" void Set_icon_config(U8_T) {}
extern "C" void send_rs232_command(void) {}
extern "C" U8_T Get_Mini_Type(void) { return 0; }
static int kind(const char *k) { return !strcmp(k, "OUT") ? 0 : !strcmp(k, "IN") ? 1 : !strcmp(k, "VAR") ? 2 : -1; }
int main(int argc, char **argv) {
  if (argc != 2) return 64; FILE *f = fopen(argv[1], "r"); if (!f) return 66;
  static U8_T code[2100]; int n = 0; unsigned b; while (n < 2000 && fscanf(f, "%2x", &b) == 1) code[n++] = (U8_T)b; fclose(f);
  char line[128], k[8]; int idx, count, dt; double val; bool first = true; unsigned long t = 0;
  while (fgets(line, sizeof line, stdin)) {
    if (sscanf(line, "set %7s %d %lf", k, &idx, &val) == 3) { S32_T *s = slot(kind(k), idx - 1); if (!s) return 65; *s = (S32_T)llround(val * 1000); }
    else if (sscanf(line, "scan %d %d", &count, &dt) == 2) { for (int i = 0; i < count; i++) { t += dt; system_timer = t / 10; miliseclast_cur = first ? 0 : dt; just_load = first ? 1 : 0; first = false; index_stack = vm_stack; memset(vm_stack, 0, sizeof vm_stack); cond = 0; op1 = op2 = 0; alarm_flag = new_alarm_flag = 0; ind_alarm_panel = 0; prog = code; S16_T r = exec_program(0, code); if (r == -1) { printf("error scan=%d\n", i); return 2; } } }
    else if (sscanf(line, "get %7s %d", k, &idx) == 2) { S32_T *s = slot(kind(k), idx - 1); if (!s) return 65; printf("%s%d=%.3f\n", k, idx, *s / 1000.0); fflush(stdout); }
    else if (!strncmp(line, "writes", 6)) { static const char *nm[] = {"OUT", "IN", "VAR"}; for (int t2 = 0; t2 < 3; t2++) for (int i = 0; i < 128; i++) if (g_writes[t2][i]) printf("wrote %s%d\n", nm[t2], i + 1); }
  }
  return 0;
}
