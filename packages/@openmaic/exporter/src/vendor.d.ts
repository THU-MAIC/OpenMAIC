// These modules are compiled from the workspace libraries by build.mjs.
declare module '#pptxgenjs' {
  export { default } from 'pptxgenjs';
}
declare module '#geometry' {
  export {
    getElementRange,
    getLineElementPath,
    getTableSubThemeColor,
    RENDER_PATH_LIMITS,
    shapeToTextFallback,
    validateShapeGeometry,
    validateSvgPath,
  } from '@openmaic/geometry';
}
declare module '#mathml2omml' {
  export { mml2omml } from 'mathml2omml';
}
