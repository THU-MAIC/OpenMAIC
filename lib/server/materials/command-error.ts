/** Why a material command was refused; nothing was changed. */
export type MaterialRefusal =
  /** Missing, deleted, another owner's, an upload past its deadline, or not a source. */
  | 'MATERIAL_NOT_FOUND'
  | 'FOLDER_NOT_FOUND'
  | 'INVALID_NAME'
  | 'UNSUPPORTED_TYPE'
  /** No bytes, or more than the type allows (`maxBytes`). */
  | 'INVALID_SIZE'
  /** No such part, or not the number of bytes that part has. */
  | 'INVALID_PART'
  /** Parts are missing (`missingParts`), or the material is still being uploaded. */
  | 'UPLOAD_INCOMPLETE'
  /** The bytes are not of the declared digest or type: compare the parts and send the wrong ones again. */
  | 'CONTENT_MISMATCH'
  | 'ALREADY_PROCESSING'
  | 'NOT_PROCESSING';

export interface MaterialRefusalDetails {
  readonly maxBytes?: number;
  readonly missingParts?: readonly number[];
}

export class MaterialCommandError extends Error {
  constructor(
    readonly code: MaterialRefusal,
    readonly details: MaterialRefusalDetails = {},
  ) {
    super(`Material command refused: ${code}`);
    this.name = 'MaterialCommandError';
  }
}
