/**
 * PDF parsing result types
 * Extended to support advanced features from providers like MinerU
 */

/**
 * Parsed PDF content with text and images
 */
export interface ParsedPdfContent {
  /** Extracted text content from the PDF */
  text: string;

  /** Array of images as base64 data URLs */
  images: string[];

  /** Extracted tables (MinerU feature) */
  tables?: Array<{
    page: number;
    data: string[][];
    caption?: string;
  }>;

  /** Extracted formulas (MinerU feature) */
  formulas?: Array<{
    page: number;
    latex: string;
    position?: { x: number; y: number; width: number; height: number };
  }>;

  /** Layout analysis (MinerU feature) */
  layout?: Array<{
    page: number;
    type: 'title' | 'text' | 'image' | 'table' | 'formula';
    content: string;
    position?: { x: number; y: number; width: number; height: number };
  }>;

  /**
   * Non-fatal issues the parser reported (a failed region, a page it had to
   * turn): the text is still usable, but the caller should know it is partial.
   */
  diagnostics?: Array<{
    severity: 'info' | 'warning' | 'error';
    message: string;
  }>;

  /** Metadata about the PDF */
  metadata?: {
    fileName?: string;
    fileSize?: number;
    pageCount: number;
    parser?: string; // 'unpdf' | 'mineru'
    /**
     * How `text` is encoded. Markdown output carries tables and formulas
     * inline, so the compatibility adapter types its block as `markdown`
     * without matching provider ids.
     */
    textFormat?: 'text' | 'markdown';
    /** The images are the WebP files a material keeps, prepared by the parser. */
    derivedImages?: boolean;
    processingTime?: number;
    taskId?: string; // MinerU task ID
    /** Image ID to base64 URL mapping (used in generation pipeline) */
    imageMapping?: Record<string, string>; // e.g., { "img_1": "data:image/png;base64,..." }
    /** PdfImage array with page numbers (used in generation pipeline) */
    pdfImages?: Array<{
      id: string;
      src: string;
      pageNumber: number;
      description?: string;
      width?: number;
      height?: number;
      /**
       * Pool asset id of the image bytes. Present only on cache-rebuilt
       * results in asset-id mode (RFC #1153 part 2 C): a server-backed cache
       * hit names the image's pool asset instead of materializing its bytes.
       */
      assetId?: string;
      /**
       * The path the provider's own text uses for this image, when it has
       * one (MinerU's markdown names images by their file, `images/<file>`),
       * so the text's references can be matched to the image.
       */
      path?: string;
    }>;
    [key: string]: unknown;
  };
}

/**
 * Request parameters for PDF parsing
 */
export interface ParsePdfRequest {
  /** PDF file to parse */
  pdf: File;
}

/**
 * Response from PDF parsing API
 */
export interface ParsePdfResponse {
  success: boolean;
  data?: ParsedPdfContent;
  error?: string;
}
