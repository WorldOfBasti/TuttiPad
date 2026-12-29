// prepare.mjs publishes these two PDF.js modules under local browser URLs.
declare module "*/vendor/pdf.mjs" {
  export * from "pdfjs-dist";
}

declare module "*/vendor/pdf_viewer.mjs" {
  export * from "pdfjs-dist/legacy/web/pdf_viewer.mjs";
}
