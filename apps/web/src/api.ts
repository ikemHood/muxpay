export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Calls the API with the session cookie. Passing a body makes it a POST. */
export async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`/api/${path}`, body && {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const data: { error?: string } = await response.json().catch(() => ({}));
    throw new ApiError(data.error || `Request failed (${response.status})`, response.status);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}
