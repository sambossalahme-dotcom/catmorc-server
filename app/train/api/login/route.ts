import { login, logout, trainError } from "@/lib/train-auth";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  try {
    return await login(request);
  } catch (error) {
    return trainError(error);
  }
}
export async function DELETE(request: Request) {
  try {
    return logout(request);
  } catch (error) {
    return trainError(error);
  }
}
