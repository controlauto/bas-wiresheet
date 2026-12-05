/* Minimal stand-in so T3000's vm_shim.h builds on Linux. */
#pragma once
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
typedef unsigned int DWORD; typedef int BOOL; typedef void *HWND; typedef unsigned char BYTE; typedef unsigned short WORD;
#define TRACE(...) ((void)0)
