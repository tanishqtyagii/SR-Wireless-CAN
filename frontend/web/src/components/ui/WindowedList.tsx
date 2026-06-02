import { CSSProperties, Fragment, ReactNode, UIEvent, useEffect, useMemo, useRef, useState } from "react";

type RenderItem<T> = (item: T, index: number, style: CSSProperties) => ReactNode;

interface WindowedListProps<T> {
  items: T[];
  getKey?: (item: T, index: number) => string;
  keyExtractor?: (item: T, index: number) => string;
  renderItem: RenderItem<T>;
  itemHeight?: number;
  rowHeight?: number;
  height?: number | string;
  overscan?: number;
  className?: string;
  viewportClassName?: string;
  contentClassName?: string;
  emptyState?: ReactNode;
  empty?: ReactNode;
}

export function WindowedList<T>({
  items,
  getKey,
  keyExtractor,
  renderItem,
  itemHeight,
  rowHeight,
  height,
  overscan = 6,
  className = "",
  viewportClassName = "",
  contentClassName = "",
  emptyState = null,
  empty = null,
}: WindowedListProps<T>) {
  const [scrollTop, setScrollTop] = useState(0);
  const [measuredHeight, setMeasuredHeight] = useState(0);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const resolvedHeight = Math.max(itemHeight ?? rowHeight ?? 72, 1);
  const resolvedKey = getKey ?? keyExtractor ?? ((_: T, index: number) => String(index));
  const resolvedEmpty = emptyState ?? empty;
  const resolvedViewportClassName = viewportClassName || contentClassName;

  useEffect(() => {
    const node = viewportRef.current;
    if (!node) return;

    if (typeof height === "number") {
      setMeasuredHeight(height);
      return;
    }

    const update = () => setMeasuredHeight(node.clientHeight || 0);
    update();

    if (typeof ResizeObserver === "undefined") {
      const handle = window.setInterval(update, 250);
      return () => window.clearInterval(handle);
    }

    const observer = new ResizeObserver(() => update());
    observer.observe(node);
    return () => observer.disconnect();
  }, [height]);

  const viewportHeight = typeof height === "number" ? height : Math.max(measuredHeight, 1);

  const { startIndex, endIndex, totalHeight } = useMemo(() => {
    const visibleCount = Math.max(1, Math.ceil(viewportHeight / resolvedHeight));
    const start = Math.max(0, Math.floor(scrollTop / resolvedHeight) - overscan);
    const end = Math.min(items.length, start + visibleCount + overscan * 2);
    return {
      startIndex: start,
      endIndex: end,
      totalHeight: items.length * resolvedHeight,
    };
  }, [items.length, overscan, resolvedHeight, scrollTop, viewportHeight]);

  const visibleItems = useMemo(
    () => items.slice(startIndex, endIndex).map((item, index) => ({ item, index: startIndex + index })),
    [endIndex, items, startIndex],
  );

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  };

  if (items.length === 0) {
    return (
      <div
        ref={viewportRef}
        className={`h-full min-h-0 overflow-y-auto ${className}`}
        style={height !== undefined ? { height } : undefined}
      >
        {resolvedEmpty}
      </div>
    );
  }

  return (
    <div
      ref={viewportRef}
      className={`h-full min-h-0 overflow-y-auto ${className}`}
      style={height !== undefined ? { height } : undefined}
      onScroll={handleScroll}
    >
      <div className={`relative ${resolvedViewportClassName}`} style={{ height: totalHeight }}>
        {visibleItems.map(({ item, index }) => (
          <Fragment key={resolvedKey(item, index)}>
            {renderItem(item, index, {
              position: "absolute",
              top: index * resolvedHeight,
              left: 0,
              right: 0,
              height: resolvedHeight,
            })}
          </Fragment>
        ))}
      </div>
    </div>
  );
}
