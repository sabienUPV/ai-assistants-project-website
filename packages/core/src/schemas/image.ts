type CropOption = 
  // Form A: Disabled (discriminant is false, value does not exist)
  | { 
      discriminant: false; 
      value?: never; // 'never' tells TS: "if discriminant is false, value is forbidden"
    }
  // Form B: Enabled (discriminant is true, value has the properties)
  | { 
      discriminant: true; 
      value: {
        cropTop?: number;
        cropRight?: number;
        cropBottom?: number;
        cropLeft?: number;
      };
    };

export interface ImageContainerSchema {
  title?: string;
  width?: number;
  height?: number;
  crop?: CropOption;
};

export interface ImageSchema extends ImageContainerSchema {
  imageSrc: string;
  alt?: string;
};