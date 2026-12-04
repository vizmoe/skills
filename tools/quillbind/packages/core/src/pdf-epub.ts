export { enhancePdfImage } from "./pdf/enhance-image.js";
export {
  cropPdfFigures,
  pdfCropBoxSpecSchema,
  pdfCropPlanSchema,
  type PdfCropBoxSpec,
  type PdfCropFiguresReport,
  type PdfCropPlan,
  type PdfCroppedFigureRecord,
} from "./pdf/crop-figures.js";
export {
  buildEpubFromPdfSpec,
  convertPdfToEpub,
  renderPdfSpecToEpub,
} from "./pdf/epub-builder.js";
