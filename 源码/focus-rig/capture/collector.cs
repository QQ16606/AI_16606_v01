// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 ZCQ_12088016606

/*
 * FocusRig - clean-room implementation.
 * Based only on docs/.../01-...frozen spec, section 4.1.
 *
 * Read-only Win32 sampling helper compiled at runtime by collector.ps1 via
 * Add-Type. It only queries the cursor position, the main screen metrics and
 * key/button state; it never hooks, blocks or injects input.
 *
 * This file is ASCII-only on purpose: Windows PowerShell 5.1 reads scripts as
 * ANSI.
 *
 * License: GPL-3.0-or-later (same as the project).
 */

using System;
using System.Runtime.InteropServices;

namespace FocusRig.Capture
{
    [StructLayout(LayoutKind.Sequential)]
    public struct PointerPoint
    {
        public int X;
        public int Y;
    }

    public sealed class FocusRigPointerProbe
    {
        public const int PrimaryVirtualKey = 0x01;
        public const int SecondaryVirtualKey = 0x02;
        public const int MiddleVirtualKey = 0x04;
        public const int MarkVirtualKey = 0x57;

        public const int ScreenWidthIndex = 0;
        public const int ScreenHeightIndex = 1;

        [DllImport("user32.dll")]
        private static extern bool GetCursorPos(out PointerPoint point);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int virtualKey);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int index);

        public int ScreenWidth = 1;
        public int ScreenHeight = 1;
        public int CursorPixelsX = 0;
        public int CursorPixelsY = 0;
        public bool PrimaryHeld = false;
        public bool SecondaryHeld = false;
        public bool MiddleHeld = false;
        public bool MarkHeld = false;

        public bool ReadScreenSize()
        {
            int width = GetSystemMetrics(ScreenWidthIndex);
            int height = GetSystemMetrics(ScreenHeightIndex);
            if (width <= 0 || height <= 0)
            {
                return false;
            }
            ScreenWidth = width;
            ScreenHeight = height;
            return true;
        }

        public bool ReadCursor()
        {
            PointerPoint point;
            if (!GetCursorPos(out point))
            {
                return false;
            }
            CursorPixelsX = point.X;
            CursorPixelsY = point.Y;
            return true;
        }

        public void ReadEdges()
        {
            PrimaryHeld = IsHeld(PrimaryVirtualKey);
            SecondaryHeld = IsHeld(SecondaryVirtualKey);
            MiddleHeld = IsHeld(MiddleVirtualKey);
            MarkHeld = IsHeld(MarkVirtualKey);
        }

        private static bool IsHeld(int virtualKey)
        {
            return (GetAsyncKeyState(virtualKey) & 0x8000) != 0;
        }
    }
}
