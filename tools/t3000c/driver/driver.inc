
/* ---- Linux CLI driver, appended at build time. Uses T3000's own Encode_Program / desassembler_program. ---- */
vector<Str_in_point> m_Input_data; vector<Str_out_point> m_Output_data; vector<Str_program_point> m_Program_data;
vector<Str_variable_point> m_Variable_data; vector<Str_variable_point> m_pvar_data; vector<Str_weekly_routine_point> m_Weekly_data;
vector<Str_annual_routine_point> m_Annual_data; vector<Control_group_point> m_screen_data; vector<Str_controller_point> m_controller_data;
char editbuf[25000]; int program_list_line = 0; int bac_program_size = 0; int bac_free_memory = 2000;
static void setup_tables() {
  m_Input_data.resize(BAC_INPUT_ITEM_COUNT); m_Output_data.resize(BAC_OUTPUT_ITEM_COUNT); m_Program_data.resize(BAC_PROGRAM_ITEM_COUNT);
  m_Variable_data.resize(BAC_VARIABLE_ITEM_COUNT); m_pvar_data.resize(BAC_PVAR_ITEM_COUNT); m_Weekly_data.resize(BAC_SCHEDULE_COUNT);
  m_Annual_data.resize(BAC_HOLIDAY_COUNT); m_screen_data.resize(BAC_SCREEN_COUNT); m_controller_data.resize(BAC_PID_COUNT);
  init_info_table(); Init_table_bank(); copy_data_to_ptrpanel(TYPE_ALL);
}
static size_t read_all(char *b, size_t cap) { size_t n = fread(b, 1, cap - 1, stdin); b[n] = 0; return n; }
static void hex_out(const unsigned char *p, int n) { for (int i = 0; i < n; i++) printf("%02x", p[i]); }
int main(int argc, char **argv) {
  if (argc != 2) { fprintf(stderr, "usage: t3000c compile|decompile < input\n"); return 64; }
  setup_tables();
  if (!strcmp(argv[1], "compile")) {
    memset(editbuf, 0, sizeof editbuf); read_all(editbuf, sizeof editbuf);
    for (char *c = editbuf; *c; ++c) *c = (char)toupper((unsigned char)*c);
    renumvar = 1; error = -1; int r = Encode_Program();
    if (error != -1 || r != 0) { printf("ERR %d %d\n%s\n", r, error, mesbuf); return 1; }
    printf("OK %d\n", my_lengthcode); hex_out((unsigned char *)mycode, my_lengthcode); printf("\n"); return 0;
  }
  if (!strcmp(argv[1], "decompile")) {
    static char hex[8192]; size_t n = read_all(hex, sizeof hex); int len = 0; memset(mycode, 0, sizeof mycode);
    for (size_t i = 0; i + 1 < n && len < 2000; ) { if (isspace((unsigned char)hex[i])) { i++; continue; } unsigned v; if (sscanf(hex + i, "%2x", &v) != 1) return 65; mycode[len++] = (char)v; i += 2; }
    m_Program_data.at(0).bytes = len; desassembler_program(); fputs(my_display, stdout); return 0;
  }
  return 64;
}
