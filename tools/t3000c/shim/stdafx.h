/* Linux shim replacing MFC precompiled header for T3000 Control Basic compiler. */
#pragma once
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cmath>
#include <cctype>
#include <vector>
#include <string>
#include <map>
using std::vector;
typedef unsigned char byte; typedef unsigned char BYTE; typedef unsigned short WORD; typedef unsigned int DWORD; typedef int BOOL;
#define TRACE(...) ((void)0)
#define _T(x) x
#include <strings.h>
#include <unistd.h>
#define _stricmp strcasecmp
#define stricmp strcasecmp
#define MAX_PATH 260
#define CP_ACP 0
#define Sleep(x) ((void)0)
static inline char *strupr(char *s){ for(char *p=s;*p;++p) *p=(char)toupper((unsigned char)*p); return s; }
static inline char *strlwr(char *s){ for(char *p=s;*p;++p) *p=(char)tolower((unsigned char)*p); return s; }
static inline char *ltoa(long v,char *b,int r){ if(r==16) sprintf(b,"%lx",(unsigned long)v); else sprintf(b,"%ld",v); return b; }
static inline char *itoa(int v,char *b,int r){ return ltoa(v,b,r); }
template<size_t N> static inline int strcpy_s(char (&d)[N],const char *s){ strncpy(d,s,N-1); d[N-1]=0; return 0; }
static inline int strcpy_s(char *d,size_t n,const char *s){ strncpy(d,s,n-1); d[n-1]=0; return 0; }
template<size_t N> static inline int strcat_s(char (&d)[N],const char *s){ strncat(d,s,N-strlen(d)-1); return 0; }
static inline int strcat_s(char *d,size_t n,const char *s){ strncat(d,s,n-strlen(d)-1); return 0; }
