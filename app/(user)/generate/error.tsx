"use client";

export default function GenerateError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-[#FED8D8] p-6 text-center text-[#A5455C]">
      <h1 className="mb-2 text-2xl">Couldn’t generate that one</h1>
      <p className="mb-6 max-w-sm text-base opacity-85">
        The request took too long or hit a temporary hiccup. Your chat is still
        here — tap below to try again.
      </p>
      <button
        onClick={() => reset()}
        className="rounded-full bg-[#FF2157] px-6 py-3 text-white"
      >
        Try again
      </button>
    </div>
  );
}
