// Synthetic MacroFactor exports, built in memory with dates relative to today.

import * as XLSX from "xlsx";

const iso = (daysAgo) => new Date(Date.now() - daysAgo * 864e5).toISOString().slice(0, 10);
const days = Array.from({ length: 30 }, (_, i) => iso(29 - i));
const trainingDays = days.filter((_, i) => i % 3 === 0);

export const COUNTS = {
  days: days.length,
  food_log: days.length * 2,
  workout_sets: trainingDays.length * 2,
};

export function workbook() {
  const wb = XLSX.utils.book_new();
  const sheet = (name, rows) => XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), name);

  sheet("Calories & Macros", days.map((d) => ({ Date: d, "Calories (kcal)": 2200, "Protein (g)": 160, "Carbs (g)": 220, "Fat (g)": 70 })));
  sheet("Expenditure", days.map((d) => ({ Date: d, Expenditure: 2600 })));
  sheet("Weight Trend", days.map((d, i) => ({ Date: d, "Trend Weight (kg)": 85 - i * 0.05 })));
  sheet("Micronutrients", days.map((d) => ({ Date: d, "Fiber (g)": 28, "Sodium (mg)": 2400 })));
  sheet("Favorites", [{ "Food Name": "E2E oats", "Serving Size": "bowl", "Serving Qty": 1, "Calories (kcal)": 400, "Protein (g)": 25, "Fat (g)": 10, "Carbs (g)": 50 }]);

  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

export function foodLog() {
  const rows = days.flatMap((d) => [`${d},08:15 AM,E2E oats,bowl,1,250,400,10,50,25`, `${d},12:30 PM,E2E salmon,fillet,1,180,380,24,0,40`]);
  const header = "Date,Time,Food Name,Serving Size,Serving Qty,Serving Weight (g),Calories (kcal),Fat (g),Carbs (g),Protein (g)";
  return Buffer.from([header, ...rows].join("\n") + "\n");
}

export function workoutLog() {
  const rows = trainingDays.flatMap((d, i) => [`${d},3600,Legs,Back Squat,Standard Set,${100 + i},5,2`, `${d},3600,Legs,Front Squat,Standard Set,${80 + i},5,2`]);
  const header = "Date,Workout Duration,Workout,Exercise,Set Type,Weight (kg),Reps,RIR";
  return Buffer.from([header, ...rows].join("\n") + "\n");
}
