function luminance(hex: string): number {
  const coefficients = [0.2126, 0.7152, 0.0722];
  return coefficients.reduce((sum, weight, index) => {
    const srgb = Number.parseInt(hex.slice(1 + 2 * index, 3 + 2 * index), 16) / 255;
    const linear = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    return sum + weight * linear;
  }, 0);
}

export function contrast(first: string, second: string): number {
  const values = [luminance(first), luminance(second)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}
