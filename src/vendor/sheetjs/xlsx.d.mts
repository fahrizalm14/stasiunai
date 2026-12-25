// Keeps the vendored bundle out of the typecheck: TypeScript reads this instead of xlsx.mjs.
export const read: (data: unknown, options?: object) => any;
export const write: (workbook: unknown, options?: object) => any;
export const utils: any;
