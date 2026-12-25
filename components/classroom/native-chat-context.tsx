'use client';

import { createContext } from 'react';

// The server selects the Pi runtime at request time. Both classroom surfaces
// need that decision before playback can create its first lecture.
export const NativeChatContext = createContext(false);
