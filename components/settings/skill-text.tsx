'use client';

// A skill's text, set as a document. Loaded with the first skill that is opened.

import remarkCjkFriendly from 'remark-cjk-friendly';
import { defaultRemarkPlugins, Streamdown } from 'streamdown';

// Emphasis beside fullwidth punctuation needs the CJK rules first.
const REMARK_PLUGINS = [remarkCjkFriendly, ...Object.values(defaultRemarkPlugins)];

export default function SkillText({ children }: { children: string }) {
  return (
    <Streamdown
      mode="static"
      className="settings-prose"
      remarkPlugins={REMARK_PLUGINS}
      remend={{ htmlTags: false }}
      controls={false}
    >
      {children}
    </Streamdown>
  );
}
