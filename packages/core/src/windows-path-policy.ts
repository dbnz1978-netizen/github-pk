export interface WindowsPathValidation {
  valid: boolean;
  reason?: string;
}

const INVALID_WINDOWS_CHARACTERS = /[<>:"|?*\u0000-\u001f]/;
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;

export function validateWindowsRelativePath(value: string): WindowsPathValidation {
  if (!value || value.length > 32767) return { valid: false, reason: "Путь пустой или превышает поддерживаемую длину Windows." };
  if (value.startsWith("/") || value.includes("\\") || /^[a-z]:/i.test(value)) {
    return { valid: false, reason: "Абсолютные пути и обратные косые черты не поддерживаются." };
  }
  const segments = value.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) {
    return { valid: false, reason: "Путь содержит пустой или переходный сегмент." };
  }
  for (const segment of segments) {
    if (INVALID_WINDOWS_CHARACTERS.test(segment)) {
      return { valid: false, reason: "Имя содержит символы, запрещённые в Windows." };
    }
    if (/[. ]$/.test(segment)) {
      return { valid: false, reason: "Имя не может заканчиваться точкой или пробелом." };
    }
    if (RESERVED_WINDOWS_NAMES.test(segment)) {
      return { valid: false, reason: "Имя совпадает с зарезервированным системным именем Windows." };
    }
  }
  return { valid: true };
}
