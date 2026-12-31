import { Schema } from 'prosemirror-model';
import schemaNodes from './nodes';
import schemaMarks from './marks';

export { schemaNodes, schemaMarks };
export const textSchema = new Schema({ nodes: schemaNodes, marks: schemaMarks });
