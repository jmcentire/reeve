// F1 (SEQ12 path-traversal containment) fixture: a legitimate in-directory
// handler module. resolveHandler must resolve 'handler.ts#run' against this
// plugin dir and return the exported function.
export function run(): void {
  // No-op: the loader only needs to resolve + register this; it is never
  // invoked in the containment test.
}
