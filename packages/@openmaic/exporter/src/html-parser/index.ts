// Reference: https://github.com/andrejewski/himalaya — rewritten in TypeScript with simplified functionality

import { lexer } from './lexer.js';
import { parser } from './parser.js';
import { format } from './format.js';
export type { AST, ElementAttribute } from './types.js';

export const toAST = (str: string) => {
  const tokens = lexer(str);
  const nodes = parser(tokens);
  return format(nodes);
};

export { formatAttributes, toHTML } from './stringify.js';
