import { prisma } from "../apps/web/src/lib/db";
import { seedDatabase } from "../apps/web/src/lib/seed";

seedDatabase()
  .then((summary) => {
    console.log(JSON.stringify(summary, null, 2));
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
