import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

export type CoverCropPosition = {
  y: number;
};

export const DEFAULT_COVER_CROP: CoverCropPosition = { y: 50 };

const MAX_COVER_SIZE = 5 * 1024 * 1024;
const OUTPUT_WIDTH = 1600;
const OUTPUT_HEIGHT = 900;

export function PublicationCoverCropControl({
  file,
  position,
  onPositionChange,
}: {
  file: File;
  position: CoverCropPosition;
  onPositionChange: (position: CoverCropPosition) => void;
}) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hasDragged, setHasDragged] = useState(false);
  const frameRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    startOffset: number;
    overflow: number;
  } | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    setDimensions(null);
    setHasDragged(false);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const isGif = file.type === "image/gif";
  const canDrag =
    dimensions !== null &&
    dimensions.height / dimensions.width > OUTPUT_HEIGHT / OUTPUT_WIDTH;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!canDrag || (event.pointerType === "mouse" && event.button !== 0)) return;
    if (event.target instanceof Element && event.target.closest("button")) return;
    const frame = frameRef.current;
    if (!frame || !dimensions) return;

    const bounds = frame.getBoundingClientRect();
    const renderedHeight = (bounds.width * dimensions.height) / dimensions.width;
    const overflow = renderedHeight - bounds.height;
    if (overflow <= 0) return;

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startOffset: (Math.min(100, Math.max(0, position.y)) / 100) * overflow,
      overflow,
    };
    setDragging(true);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    event.preventDefault();
    const offset = Math.min(
      drag.overflow,
      Math.max(0, drag.startOffset + event.clientY - drag.startY),
    );
    if (event.clientY !== drag.startY) setHasDragged(true);
    onPositionChange({ y: (offset / drag.overflow) * 100 });
  };

  const stopDragging = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!canDrag || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    const direction = event.key === "ArrowUp" ? 1 : -1;
    onPositionChange({
      y: Math.min(100, Math.max(0, position.y + direction * step)),
    });
  };

  return (
    <div className="space-y-2">
      <div
        ref={frameRef}
        role="slider"
        tabIndex={0}
        aria-label="Reposition cover image"
        aria-orientation="vertical"
        aria-valuenow={Math.round(position.y)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-disabled={!canDrag}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={stopDragging}
        onPointerCancel={stopDragging}
        className={`relative aspect-video w-full touch-none select-none overflow-hidden rounded-md border bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
          canDrag ? (dragging ? "cursor-grabbing" : "cursor-move") : ""
        }`}
      >
        {previewUrl && (
          <img
            src={previewUrl}
            alt=""
            draggable={false}
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              setDimensions({ width: naturalWidth, height: naturalHeight });
              if (naturalHeight > naturalWidth) onPositionChange({ y: 0 });
            }}
            className="h-full w-full object-cover"
            style={{ objectPosition: `50% ${position.y}%` }}
          />
        )}
        {canDrag && !hasDragged && (
          <span className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded bg-black/60 px-2 py-1 text-xs text-white">
            Drag to reposition
          </span>
        )}
      </div>
      {isGif && (
        <p className="text-xs text-muted-foreground">
          Cropping a GIF saves its current frame as a still image.
        </p>
      )}
    </div>
  );
}

export async function cropPublicationCover(
  file: File,
  position: CoverCropPosition,
): Promise<File> {
  const sourceUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const source = new Image();
      source.onload = () => resolve(source);
      source.onerror = () => reject(new Error("Could not read the selected cover image."));
      source.src = sourceUrl;
    });
    if (!image.naturalWidth || !image.naturalHeight) {
      throw new Error("The selected cover image has invalid dimensions.");
    }

    const canvas = document.createElement("canvas");
    canvas.width = OUTPUT_WIDTH;
    canvas.height = OUTPUT_HEIGHT;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare the adjusted cover image.");

    const scale = Math.max(
      OUTPUT_WIDTH / image.naturalWidth,
      OUTPUT_HEIGHT / image.naturalHeight,
    );
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    const y = Math.min(100, Math.max(0, position.y)) / 100;
    const offsetX = (width - OUTPUT_WIDTH) / 2;
    const offsetY = (height - OUTPUT_HEIGHT) * y;
    context.drawImage(image, -offsetX, -offsetY, width, height);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/webp", 0.9),
    );
    if (!blob) throw new Error("Could not encode the adjusted cover image.");
    if (blob.size > MAX_COVER_SIZE) {
      throw new Error("The adjusted cover image exceeds the 5 MB limit.");
    }

    const outputType = blob.type || "image/png";
    const extensionByType: Record<string, string> = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
    };
    const extension = extensionByType[outputType];
    if (!extension) throw new Error("The adjusted cover image has an unsupported format.");
    const name = file.name.replace(/\.[^.]+$/, "") || "publication-cover";
    return new File([blob], `${name}-cropped.${extension}`, {
      type: outputType,
      lastModified: Date.now(),
    });
  } finally {
    URL.revokeObjectURL(sourceUrl);
  }
}
