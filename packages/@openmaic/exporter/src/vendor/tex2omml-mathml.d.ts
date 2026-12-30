export function mathmlToOmml(mathml: string): {
  omml: string;
  warnings: { element: string; message: string }[];
};
