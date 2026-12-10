// esbuild loads .svg imports as text (extension/build.mjs).
declare module "*.svg" {
  const markup: string;
  export default markup;
}
