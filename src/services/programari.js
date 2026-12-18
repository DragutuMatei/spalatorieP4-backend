import { getCollection } from "../utils/collections.js";
import { getIO } from "../utils/socket.js";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import customParseFormat from "dayjs/plugin/customParseFormat.js";
import { deleteProgramariOlderThanThreeDays } from "./cleanup.js";
import {
  sendBookingConfirmationEmail,
  sendDeletedBookingEmail,
} from "./emailService.js";
import { isLaundryActive } from "./settings.js";

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(customParseFormat);
dayjs.tz.setDefault("Europe/Bucharest");

const BUCURESTI_TZ = "Europe/Bucharest";
const DRYER_MACHINE = "Uscator";
const DRYER_MACHINES = ["Uscator", "Uscator 1", "Uscator 2"];

const isDryerMachine = (machine) => {
  if (!machine || typeof machine !== "string") return false;
  const lower = machine.trim().toLowerCase();
  return (
    lower === "uscator" ||
    lower === "uscator 1" ||
    lower === "uscator1" ||
    lower === "uscator 2" ||
    lower === "uscator2" ||
    lower.startsWith("uscator")
  );
};

const getDryerQueryMachines = (machine) => {
  if (!machine || typeof machine !== "string") return ["Uscator", "Uscator 1", "uscator", "uscator 1", "uscator1"];
  const lower = machine.trim().toLowerCase();
  if (lower === "uscator 1" || lower === "uscator" || lower === "uscator1") {
    return ["Uscator", "Uscator 1", "uscator", "uscator 1", "uscator1"];
  }
  if (lower === "uscator 2" || lower === "uscator2") {
    return ["Uscator 2", "uscator 2", "uscator2"];
  }
  return [machine];
};

const toBucharestDayjs = (value) => {
  if (value === undefined || value === null) {
    return dayjs.invalid();
  }

  // If it's already a dayjs object, just ensure it's in the right timezone
  if (dayjs.isDayjs(value)) {
    return value.tz();
  }

  if (value instanceof Date || typeof value === "number") {
    return dayjs(value).tz();
  }

  if (typeof value === "object") {
    if (value.seconds !== undefined) {
      const nanos = value.nanoseconds ?? value._nanoseconds ?? 0;
      return dayjs.unix(value.seconds).add(Math.floor(nanos / 1_000_000), "millisecond").tz();
    }
    if (value._seconds !== undefined) {
      const nanos = value._nanoseconds ?? value.nanoseconds ?? 0;
      return dayjs.unix(value._seconds).add(Math.floor(nanos / 1_000_000), "millisecond").tz();
    }
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.includes("T")) {
      return dayjs(trimmed).tz();
    }
    if (trimmed.includes("/")) {
      if (trimmed.includes(":") && trimmed.includes(" ")) {
        return dayjs.tz(trimmed, ["DD/MM/YYYY HH:mm:ss", "DD/MM/YYYY HH:mm"], BUCURESTI_TZ);
      }
      return dayjs.tz(trimmed, "DD/MM/YYYY", BUCURESTI_TZ);
    }
    if (trimmed.includes("-")) {
      if (trimmed.includes(":") && trimmed.includes(" ")) {
        return dayjs.tz(trimmed, ["YYYY-MM-DD HH:mm:ss", "YYYY-MM-DD HH:mm"], BUCURESTI_TZ);
      }
      return dayjs.tz(trimmed, "YYYY-MM-DD", BUCURESTI_TZ);
    }
    return dayjs(trimmed).tz();
  }

  return dayjs(value).tz();
};

const formatBucharestDate = (value, formatStr = "DD/MM/YYYY") => {
  const date = toBucharestDayjs(value);
  return date.isValid() ? date.format(formatStr) : "";
};

const saveProgramare = async (req, res) => {
  const { programareData } = req.body;

  try {
    let userRole = "user";

    if (!programareData?.machine) {
      return {
        code: 400,
        success: false,
        message: "Tipul mașinii este obligatoriu pentru programare.",
      };
    }

    if (!(await isLaundryActive())) {
      return {
        code: 403,
        success: false,
        message:
          "Această spălătorie nu mai este activă. Noua spălătorie se află pe spalatorie.osfiir.ro.",
      };
    }

    if (programareData?.user) {
      const userUid = programareData.user.uid;
      if (userUid) {
        try {
          const userDoc = await getCollection("users").doc(userUid).get();
          if (userDoc.exists) {
            const userData = userDoc.data();
            userRole = userData.role || "user";
            if (!programareData.user.numeComplet && (userData.numeComplet || userData.displayName || userData.name)) {
              programareData.user.numeComplet = userData.numeComplet || userData.displayName || userData.name;
            }
            if (!programareData.user.camera && userData.camera) {
              programareData.user.camera = userData.camera;
            }
            if (!programareData.user.telefon && userData.telefon) {
              programareData.user.telefon = userData.telefon;
            }
            if (!programareData.user.email) {
              programareData.user.email =
                userData.google?.email || userData.email || "";
            }
          }
        } catch (lookupError) {
          console.warn("Unable to enrich programare user data:", lookupError);
        }
      }
    }

    const isDryerBooking = isDryerMachine(programareData.machine);

    if (isDryerBooking) {
      const durationMinutes = Number(programareData.durationMinutes);
      if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
        return {
          code: 400,
          success: false,
          message: "Durata pentru uscător trebuie să fie un număr pozitiv.",
        };
      }

      const startTimeBucharest = programareData.startTimestamp
        ? toBucharestDayjs(programareData.startTimestamp)
        : toBucharestDayjs(
          `${programareData.date} ${programareData.start_interval_time}`
        );

      if (!startTimeBucharest.isValid()) {
        return {
          code: 400,
          success: false,
          message: "Data pentru uscător nu este validă.",
        };
      }

      const endTimeBucharest = startTimeBucharest.add(durationMinutes, "minute");

      programareData.date = startTimeBucharest.format("DD/MM/YYYY");
      programareData.start_interval_time = startTimeBucharest.format("HH:mm");
      programareData.final_interval_time = endTimeBucharest.format("HH:mm");
      programareData.startsAt = startTimeBucharest.valueOf();
      programareData.endsAt = endTimeBucharest.valueOf();
      programareData.duration = durationMinutes;
      programareData.active =
        programareData.active ||
        {
          status: true,
          message: "Program uscător activ",
          startedAt: new Date(),
        };
    } else {
      programareData.duration = calculateDuration(
        programareData.start_interval_time,
        programareData.final_interval_time
      );

      // Verificare limită de 4 intervale (2 ore) pe zi per cont pentru utilizatorii cu rolul "user"
      if (userRole === "user" && programareData.user?.uid) {
        const targetDate = formatBucharestDate(programareData.date);
        const programariRef = getCollection("programari")
          .where("user.uid", "==", programareData.user.uid)
          .where("active.status", "==", true);
        
        const snapshot = await programariRef.get();
        let existingIntervals = 0;
        
        const parseTimeToMinutesLocal = (timeStr) => {
          if (!timeStr) return 0;
          const [hours, minutes] = timeStr.split(":").map(Number);
          return hours * 60 + minutes;
        };

        snapshot.forEach((doc) => {
          const data = doc.data();
          const docDate = formatBucharestDate(data.date);
          if (docDate === targetDate) {
            const startMins = parseTimeToMinutesLocal(data.start_interval_time);
            const endMins = parseTimeToMinutesLocal(data.final_interval_time);
            if (endMins > startMins) {
              existingIntervals += (endMins - startMins) / 30;
            }
          }
        });

        const newStartMins = parseTimeToMinutesLocal(programareData.start_interval_time);
        const newEndMins = parseTimeToMinutesLocal(programareData.final_interval_time);
        const newIntervals = (newEndMins - newStartMins) / 30;

        if (existingIntervals + newIntervals > 4) {
          return {
            code: 403,
            success: false,
            message: "Ai atins limita de 2 ore (4 intervale) pe zi per cont.",
          };
        }
      }
    }

    if (!programareData.active || typeof programareData.active !== "object") {
      programareData.active = {
        status: true,
        message: isDryerBooking ? "Program uscător activ" : "Programare nouă",
        startedAt: new Date(),
      };
    } else if (programareData.active.status === undefined) {
      programareData.active.status = true;
    }

    // Verificăm dacă există conflict de programare
    const conflictCheck = await checkForConflicts(
      programareData.date,
      programareData.start_interval_time,
      programareData.final_interval_time,
      programareData.machine
    );

    if (conflictCheck.hasConflict) {
      return {
        code: 409, // Conflict status code
        success: false,
        message:
          "Există deja o programare pentru această mașină în intervalul selectat!",
        conflictDetails: conflictCheck.conflicts,
      };
    }

    const proRef = await getCollection("programari").add(programareData);
    const content = await proRef.get();
    const data = { ...content.data(), uid: proRef.id };

    try {
      await sendBookingConfirmationEmail({
        to: programareData.user.email,
        fullName: programareData.user.numeComplet,
        room: programareData.user.camera,
        machine: programareData.machine,
        date: programareData.date,
        startTime: programareData.start_interval_time,
        duration: programareData.duration,
      });
    } catch (emailError) {
      console.error("Error sending confirmation email:", emailError);
    }

    return {
      code: 200,
      success: true,
      message: "Programare saved successfully",
      programare: data,
    };
  } catch (error) {
    console.error("Error saving programare:", error);
    return {
      code: 500,
      success: false,
      message: "Error saving programare",
      error: error.message,
    };
  }
};

const getProgramareByUserUid = async (req, res) => {
  const { uid } = req.params;

  try {
    const programariRef = getCollection("programari").where(
      "user.uid",
      "==",
      uid
    );
    const snapshot = await programariRef.get();

    if (snapshot.empty) {
      return {
        code: 404,
        success: false,
        message: "No programari found for this user",
      };
    }

    const programari = [];
    snapshot.forEach((doc) => {
      const data = doc.data();
      if (!data.hiddenForUser) {
        if (!data.active || typeof data.active !== "object") {
          data.active = {
            status: data.active === false ? false : true,
            message: data.active === false ? "Anulată" : "Activă",
          };
        } else if (data.active.status === undefined) {
          data.active.status = true;
        }

        if (isDryerMachine(data.machine)) {
          if (!Number.isFinite(data.startsAt)) {
            if (Number.isFinite(data.startTimestamp)) {
              data.startsAt = data.startTimestamp;
            } else {
              const startDay = toBucharestDayjs(`${data.date} ${data.start_interval_time}`);
              if (startDay.isValid()) data.startsAt = startDay.valueOf();
            }
          }
          if (!Number.isFinite(data.endsAt)) {
            if (Number.isFinite(data.endTimestamp)) {
              data.endsAt = data.endTimestamp;
            } else {
              const endDay = toBucharestDayjs(`${data.date} ${data.final_interval_time}`);
              if (endDay.isValid()) data.endsAt = endDay.valueOf();
            }
          }
        }

        programari.push({ uid: doc.id, ...data });
      }
    });

    if (programari.length === 0) {
      return {
        code: 404,
        success: false,
        message: "No visible programari found for this user",
      };
    }

    programari.sort((a, b) => {
      const dateA = dayjs(a.date, "DD/MM/YYYY");
      const dateB = dayjs(b.date, "DD/MM/YYYY");
      return dateB.diff(dateA);
    });

    return {
      code: 200,
      success: true,
      programari,
      message: "Programari found for this user",
    };
  } catch (error) {
    console.error("Error fetching programari by user:", error);
    return {
      code: 500,
      success: false,
      message: "Error fetching programari",
      error: error.message,
    };
  }
};

const checkForConflicts = async (date, startTime, endTime, machine) => {
  try {
    // Convertim data în format consistent pentru comparare
    const targetDate = formatBucharestDate(date);
    const targetMachines = isDryerMachine(machine)
      ? getDryerQueryMachines(machine)
      : [machine];

    // Query pentru programările din aceeași zi
    const programariRef = getCollection("programari")
      .where("active.status", "==", true)
      .where("machine", "in", targetMachines);

    const snapshot = await programariRef.get();

    if (snapshot.empty) {
      return { hasConflict: false, conflicts: [] };
    }

    const conflicts = [];
    const updates = [];
    const now = dayjs().tz(BUCURESTI_TZ).valueOf();

    await Promise.all(
      snapshot.docs.map(async (doc) => {
        const programare = doc.data();

        let endsAtMillis = Number.isFinite(programare.endsAt) ? programare.endsAt : null;
        if (!Number.isFinite(endsAtMillis) && Number.isFinite(programare.endTimestamp)) {
          endsAtMillis = programare.endTimestamp;
        }
        if (!Number.isFinite(endsAtMillis)) {
          const bDate = formatBucharestDate(programare.date);
          if (bDate && programare.final_interval_time) {
            const endCandidate = dayjs.tz(`${bDate} ${programare.final_interval_time}`, "DD/MM/YYYY HH:mm", BUCURESTI_TZ);
            if (endCandidate.isValid()) endsAtMillis = endCandidate.valueOf();
          }
        }

        if (
          isDryerMachine(programare.machine) &&
          (programare.active?.status === true || !programare.active) &&
          Number.isFinite(endsAtMillis) &&
          endsAtMillis <= now
        ) {
          updates.push(
            doc.ref.update({
              active: {
                status: false,
                message: "Program uscător finalizat automat",
                expiredAt: new Date(),
              },
            })
          );
          return;
        }

        const programareDate = formatBucharestDate(programare.date);

        if (programareDate === targetDate) {
          const hasTimeConflict = checkTimeOverlap(
            startTime,
            endTime,
            programare.start_interval_time,
            programare.final_interval_time
          );

          if (hasTimeConflict) {
            conflicts.push({
              uid: doc.id,
              user: programare.user.numeComplet,
              camera: programare.user.camera,
              start_time: programare.start_interval_time,
              end_time: programare.final_interval_time,
            });
          }
        }
      })
    );

    if (updates.length) {
      try {
        await Promise.all(updates);
      } catch (error) {
        console.warn(
          "Failed to auto-expire dryer bookings during conflict check",
          error
        );
      }
    }

    let maintenanceConflicts = [];

    if (isDryerMachine(machine)) {
      const maintenanceRef = getCollection("maintenance")
        .where("machine", "in", targetMachines)
        .where("date", "==", targetDate);

      const maintenanceSnapshot = await maintenanceRef.get();

      if (!maintenanceSnapshot.empty) {
        const requestedStartMinutes = parseTimeToMinutes(startTime);
        const requestedEndMinutes = parseTimeToMinutes(endTime);

        maintenanceSnapshot.forEach((doc) => {
          const maintenance = doc.data();
          const maintenanceStartMinutes = parseTimeToMinutes(
            maintenance.startTime || maintenance.start_interval_time
          );
          const maintenanceEndMinutes = parseTimeToMinutes(
            maintenance.endTime || maintenance.final_interval_time
          );

          const overlapsMaintenance =
            requestedStartMinutes < maintenanceEndMinutes &&
            requestedEndMinutes > maintenanceStartMinutes;

          if (overlapsMaintenance) {
            maintenanceConflicts.push({
              maintenanceId: doc.id,
              maintenance,
            });
          }
        });
      }
    }

    return {
      hasConflict:
        conflicts.length > 0 || maintenanceConflicts.length > 0,
      conflicts: conflicts,
      maintenanceConflicts,
    };
  } catch (error) {
    console.error("Error checking for conflicts:", error);
    throw error;
  }
};

const checkTimeOverlap = (start1, end1, start2, end2) => {
  // Convertim orele în minute pentru comparare mai ușoară
  const timeToMinutes = (timeStr) => {
    const [hours, minutes] = timeStr.split(":").map(Number);
    return hours * 60 + minutes;
  };

  const start1Minutes = timeToMinutes(start1);
  const end1Minutes = timeToMinutes(end1);
  const start2Minutes = timeToMinutes(start2);
  const end2Minutes = timeToMinutes(end2);

  // Verificăm dacă intervalele se suprapun
  // Două intervale se suprapun dacă:
  // start1 < end2 && start2 < end1
  return start1Minutes < end2Minutes && start2Minutes < end1Minutes;
};

const getAllProgramari = async (req, res) => {
  try {
    let programareRef = getCollection("programari");
    const snapshot = await programareRef.get();

    // If no bookings at all, return empty list (200 OK)
    if (snapshot.empty) {
      return {
        code: 200,
        success: true,
        programari: [],
        message: "No programari found",
      };
    }

    const programari = [];
    const userCache = {};

    const nowValue = dayjs().tz(BUCURESTI_TZ).valueOf();
    const targetDate = req.query.date;
    const includeInactive = req.query.includeInactive === "true";

    for (const doc of snapshot.docs) {
      const data = doc.data();

      // Normalize active field
      if (!data.active || typeof data.active !== "object") {
        data.active = {
          status: data.active === false ? false : true,
          message: data.active === false ? "Anulată" : "Activă",
        };
      } else if (data.active.status === undefined) {
        data.active.status = true;
      }

      // Normalize dryer timestamps
      if (isDryerMachine(data.machine)) {
        if (!Number.isFinite(data.startsAt)) {
          if (Number.isFinite(data.startTimestamp)) {
            data.startsAt = data.startTimestamp;
          } else {
            const startDay = toBucharestDayjs(`${data.date} ${data.start_interval_time}`);
            if (startDay.isValid()) data.startsAt = startDay.valueOf();
          }
        }
        if (!Number.isFinite(data.endsAt)) {
          if (Number.isFinite(data.endTimestamp)) {
            data.endsAt = data.endTimestamp;
          } else {
            const endDay = toBucharestDayjs(`${data.date} ${data.final_interval_time}`);
            if (endDay.isValid()) data.endsAt = endDay.valueOf();
          }
        }
      }

      // Filter by date if requested
      if (targetDate) {
        const docDate = formatBucharestDate(data.date);

        // Exception: Always include active dryer bookings regardless of date
        // so the frontend knows the dryer is busy right now.
        let isActiveDryer =
          isDryerMachine(data.machine) &&
          data.active &&
          data.active.status === true;

        if (isActiveDryer) {
          // Double check that it is NOT in the past
          let endsAtMillis = Number.isFinite(data.endsAt) ? data.endsAt : null;
          if (
            !Number.isFinite(endsAtMillis) &&
            Number.isFinite(data.endTimestamp)
          ) {
            endsAtMillis = data.endTimestamp;
          }

          if (!Number.isFinite(endsAtMillis)) {
            const bookingDate = formatBucharestDate(data.date);
            if (bookingDate) {
              const endCandidate = dayjs.tz(
                `${bookingDate} ${data.final_interval_time || ""}`,
                "DD/MM/YYYY HH:mm",
                BUCURESTI_TZ
              );
              if (endCandidate.isValid()) {
                endsAtMillis = endCandidate.valueOf();
              }
            }
          }

          if (Number.isFinite(endsAtMillis) && endsAtMillis <= nowValue) {
            isActiveDryer = false;
          }
        }

        if (docDate !== targetDate && !isActiveDryer) {
          continue;
        }
      }

      const isActive = data.active && data.active.status === true;

      // Logic for auto-expiring dryer bookings (only if they appear active)
      if (isActive && isDryerMachine(data.machine)) {
        let endsAtMillis = Number.isFinite(data.endsAt) ? data.endsAt : null;
        if (!Number.isFinite(endsAtMillis) && Number.isFinite(data.endTimestamp)) {
          endsAtMillis = data.endTimestamp;
        }

        if (!Number.isFinite(endsAtMillis)) {
          const bookingDate = formatBucharestDate(data.date);
          if (bookingDate) {
            const endCandidate = dayjs.tz(
              `${bookingDate} ${data.final_interval_time || ""}`,
              "DD/MM/YYYY HH:mm",
              BUCURESTI_TZ
            );
            if (endCandidate.isValid()) {
              endsAtMillis = endCandidate.valueOf();
            }
          }
        }

        if (Number.isFinite(endsAtMillis) && endsAtMillis <= nowValue) {
          const updatedActiveState = {
            status: false,
            message: "Program uscător finalizat automat",
            expiredAt: new Date(),
          };

          try {
            await doc.ref.update({ active: updatedActiveState });
            
            // Delete old inactive dryer bookings to keep DB clean
            const targetMachines = getDryerQueryMachines(data.machine);
            getCollection("programari")
              .where("machine", "in", targetMachines)
              .where("active.status", "==", false)
              .get()
              .then((snapshot) => {
                snapshot.forEach((inactiveDoc) => {
                  if (inactiveDoc.id !== doc.id) {
                    inactiveDoc.ref.delete().catch(err => console.error("Failed to delete old inactive dryer booking", err));
                    getIO().emit("programare", { action: "delete", programareId: inactiveDoc.id });
                  }
                });
              })
              .catch(err => console.error("Error finding old inactive dryer bookings", err));

            const expiredProgramare = {
              uid: doc.id,
              ...data,
              active: updatedActiveState,
            };
            getIO().emit("programare", {
              action: "update",
              programare: expiredProgramare,
            });

            // If this booking just expired, and we only want active ones, skip it unless includeInactive is true
            if (!includeInactive) {
              continue;
            }
            // Update local data to reflect expiry
            data.active = updatedActiveState;

          } catch (updateError) {
            console.error(
              "Failed to auto-expire dryer booking",
              doc.id,
              updateError
            );
          }
        }
      }

      // Final decision: do we include this booking in the response?
      // Yes if includeInactive is true OR if it's still active
      if (includeInactive || (data.active && data.active.status === true)) {
        const bookingUser = data.user || {};
        const userUid = bookingUser.uid;

        if (userUid && (!bookingUser.telefon || !bookingUser.email)) {
          if (!userCache[userUid]) {
            try {
              const userDoc = await getCollection("users").doc(userUid).get();
              userCache[userUid] = userDoc.exists ? userDoc.data() : null;
            } catch (lookupError) {
              console.warn(
                "Unable to load user for booking",
                userUid,
                lookupError
              );
              userCache[userUid] = null;
            }
          }

          const cachedUser = userCache[userUid];
          if (cachedUser) {
            data.user = {
              ...bookingUser,
              telefon: bookingUser.telefon || cachedUser.telefon || "",
              email:
                bookingUser.email ||
                cachedUser.google?.email ||
                cachedUser.email ||
                "",
            };
          }
        }

        programari.push({ uid: doc.id, ...data });
      }
    }

    return {
      code: 200,
      success: true,
      programari,
      message: "Programari fetched successfully",
    };
  } catch (error) {
    console.error("Error fetching programari:", error);
    return {
      code: 500,
      success: false,
      message: "Error fetching programari",
      error: error.message,
    };
  }
};

const updateProgramare = async (req, res) => {
  const { programareId, updatedData } = req.body;

  try {
    const programareRef = getCollection("programari").doc(programareId);
    const existingDoc = await programareRef.get();

    if (!existingDoc.exists) {
      return {
        code: 404,
        success: false,
        message: "Programare not found",
      };
    }

    const existingData = existingDoc.data();
    const shouldValidateConflicts =
      updatedData.date ||
      updatedData.start_interval_time ||
      updatedData.final_interval_time ||
      updatedData.machine;

    if (shouldValidateConflicts) {
      const finalData = {
        date: updatedData.date || existingData.date,
        start_interval_time:
          updatedData.start_interval_time || existingData.start_interval_time,
        final_interval_time:
          updatedData.final_interval_time || existingData.final_interval_time,
        machine: updatedData.machine || existingData.machine,
      };

      const conflictCheck = await checkForConflictsExcluding(
        finalData.date,
        finalData.start_interval_time,
        finalData.final_interval_time,
        finalData.machine,
        programareId
      );

      if (conflictCheck.hasConflict) {
        return {
          code: 409,
          success: false,
          message:
            "Există deja o programare pentru această mașină în intervalul selectat!",
          conflictDetails: conflictCheck.conflicts,
        };
      }
    }

    await programareRef.update(updatedData);
    const updatedDoc = await programareRef.get();
    const updatedProgramare = { uid: programareId, ...updatedDoc.data() };

    getIO().emit("programare", {
      action: "update",
      programare: updatedProgramare,
    });

    return {
      code: 200,
      success: true,
      message: "Programare updated successfully",
      programare: updatedProgramare,
    };
  } catch (error) {
    console.error("Error updating programare:", error);
    return {
      code: 500,
      success: false,
      message: "Error updating programare",
      error: error.message,
    };
  }
};

const checkForConflictsExcluding = async (
  date,
  startTime,
  endTime,
  machine,
  excludeId
) => {
  try {
    const targetDate = formatBucharestDate(date);

    const targetMachines = isDryerMachine(machine)
      ? getDryerQueryMachines(machine)
      : [machine];

    const programariRef = getCollection("programari")
      .where("active.status", "==", true)
      .where("machine", "in", targetMachines);

    const snapshot = await programariRef.get();

    if (snapshot.empty) {
      return { hasConflict: false, conflicts: [] };
    }

    const conflicts = [];
    const updates = [];
    const now = dayjs().tz(BUCURESTI_TZ).valueOf();

    await Promise.all(
      snapshot.docs.map(async (doc) => {
        if (doc.id === excludeId) {
          return;
        }

        const programare = doc.data();

        let endsAtMillis = Number.isFinite(programare.endsAt) ? programare.endsAt : null;
        if (!Number.isFinite(endsAtMillis) && Number.isFinite(programare.endTimestamp)) {
          endsAtMillis = programare.endTimestamp;
        }
        if (!Number.isFinite(endsAtMillis)) {
          const bDate = formatBucharestDate(programare.date);
          if (bDate && programare.final_interval_time) {
            const endCandidate = dayjs.tz(`${bDate} ${programare.final_interval_time}`, "DD/MM/YYYY HH:mm", BUCURESTI_TZ);
            if (endCandidate.isValid()) endsAtMillis = endCandidate.valueOf();
          }
        }

        if (
          isDryerMachine(programare.machine || machine) &&
          (programare.active?.status === true || !programare.active) &&
          Number.isFinite(endsAtMillis) &&
          endsAtMillis <= now
        ) {
          updates.push(
            doc.ref.update({
              active: {
                status: false,
                message: "Program uscător finalizat automat",
                expiredAt: new Date(),
              },
            })
          );
          return;
        }

        const programareDate = formatBucharestDate(programare.date);

        if (programareDate === targetDate) {
          const hasTimeConflict = checkTimeOverlap(
            startTime,
            endTime,
            programare.start_interval_time,
            programare.final_interval_time
          );

          if (hasTimeConflict) {
            conflicts.push({
              uid: doc.id,
              user: programare.user.numeComplet,
              camera: programare.user.camera,
              start_time: programare.start_interval_time,
              end_time: programare.final_interval_time,
            });
          }
        }
      })
    );

    if (updates.length) {
      try {
        await Promise.all(updates);
      } catch (error) {
        console.warn(
          "Failed to auto-expire dryer bookings during conflict exclusion check",
          error
        );
      }
    }

    return {
      hasConflict: conflicts.length > 0,
      conflicts: conflicts,
    };
  } catch (error) {
    console.error("Error checking for conflicts:", error);
    throw error;
  }
};

const deleteProgramare = async (req, res) => {
  const { uid } = req.params;

  try {
    const programareRef = getCollection("programari").doc(uid);
    const bookingDoc = await programareRef.get();

    if (!bookingDoc.exists) {
      return {
        code: 404,
        success: false,
        message: "Programare not found",
      };
    }

    const bookingData = bookingDoc.data();
    const isDryer = isDryerMachine(bookingData.machine);
    const isAlreadyInactive = bookingData.active?.status === false;

    if (isDryer && !isAlreadyInactive) {
      // Soft delete for ACTIVE dryer booking: just set active status to false
      // This preserves it for the 'Last Used' query until the NEXT one replaces it
      const updatedActiveState = {
        status: false,
        message: "Anulat de utilizator",
        cancelledAt: new Date(),
      };
      await programareRef.update({ active: updatedActiveState });

      // Clean up other inactive dryer bookings so we only keep the latest
      const targetMachines = getDryerQueryMachines(bookingData.machine);
      getCollection("programari")
        .where("machine", "in", targetMachines)
        .where("active.status", "==", false)
        .get()
        .then((snapshot) => {
          snapshot.forEach((inactiveDoc) => {
            if (inactiveDoc.id !== uid) {
              inactiveDoc.ref.delete().catch(err => console.error("Failed to delete old inactive dryer booking", err));
            }
          });
        })
        .catch(err => console.error("Error finding old inactive dryer bookings", err));

      // Emit update instead of delete so frontend can reflect status change
      const updatedBooking = { ...bookingData, uid, active: updatedActiveState };
      getIO().emit("programare", { action: "update", programare: updatedBooking });
    } else if (isDryer && isAlreadyInactive) {
      // Nu ștergem din DB pentru a păstra istoricul "Ultima utilizare"
      // Îl marcăm doar ca ascuns pentru ca utilizatorul să nu îl mai vadă în "Programările mele"
      await programareRef.update({ hiddenForUser: true });
      
      getIO().emit("programare", { action: "delete", programareId: uid });
      return {
        code: 200,
        success: true,
        message: "Programare ascunsă din listă (istoric păstrat)",
      };
    } else {
      // Hard delete pentru M1/M2/M3
      await programareRef.delete();
      getIO().emit("programare", { action: "delete", programareId: uid });
    }

    const userUid = bookingData.user?.uid;
    let userEmail = bookingData.user?.email || "";
    let userData = null;

    if (userUid) {
      try {
        const userDoc = await getCollection("users").doc(userUid).get();
        if (userDoc.exists) {
          userData = userDoc.data();
          userEmail = userData.google?.email || userData.email || userEmail;
        }
      } catch (userError) {
        console.warn(
          "Unable to load user for cancellation email",
          userUid,
          userError
        );
      }
    }

    try {
      await sendDeletedBookingEmail({
        body: {
          to: userEmail,
          fullName: bookingData.user?.numeComplet || "",
          room: bookingData.user?.camera || "",
          machine: bookingData.machine,
          date: formatBucharestDate(bookingData.date),
          startTime: bookingData.start_interval_time,
          endTime: bookingData.final_interval_time,
          duration:
            bookingData.duration ||
            calculateDuration(
              bookingData.start_interval_time,
              bookingData.final_interval_time
            ),
          reason: "Anulat de utilizator",
        },
      });
    } catch (emailError) {
      console.error(
        "Error sending cancellation email (user delete):",
        emailError
      );
    }

    // Handled above for dryer (update) vs M1/M2 (delete)
    // getIO().emit("programare", { action: "delete", programareId: uid });

    return {
      code: 200,
      success: true,
      message: isDryer ? "Programare marked as inactive successfully" : "Programare deleted successfully",
    };
  } catch (error) {
    console.error("Error deleting programare:", error);
    return {
      code: 500,
      success: false,
      message: "Error deleting programare",
      error: error.message,
    };
  }
};

// Delete booking with reason (admin only)
const deleteProgramareWithReason = async (req, res) => {
  const { bookingId, reason } = req.body;

  try {
    // Get booking details
    const bookingRef = getCollection("programari").doc(bookingId);
    const bookingDoc = await bookingRef.get();

    if (!bookingDoc.exists) {
      return {
        code: 404,
        success: false,
        message: "Booking not found",
      };
    }

    const bookingData = bookingDoc.data();

    // Get user details
    const userRef = getCollection("users").doc(bookingData.user.uid);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      console.warn(
        `User ${bookingData.user.uid} not found in users collection`
      );
    }

    const userData = userDoc.exists ? userDoc.data() : null;

    // Create notification
    await getCollection("notifications").add({
      userId: bookingData.user.uid,
      date: bookingData.date,
      machine: bookingData.machine,
      startTime: bookingData.start_interval_time,
      endTime: bookingData.final_interval_time,
      duration:
        bookingData.duration ||
        calculateDuration(
          bookingData.start_interval_time,
          bookingData.final_interval_time
        ),
      reason: reason,
      createdAt: new Date(),
      userDetails: {
        numeComplet: bookingData.user.numeComplet,
        camera: bookingData.user.camera,
        email:
          userData?.google?.email || userData?.email || bookingData.user.email,
      },
    });

    // Delete the booking
    await bookingRef.delete();

    try {
      const { sendDeletedBookingEmail } = await import("./emailService.js");
      await sendDeletedBookingEmail({
        body: {
          to:
            userData?.google?.email ||
            userData?.email ||
            bookingData.user.email,
          fullName: bookingData.user.numeComplet,
          room: bookingData.user.camera,
          machine: bookingData.machine,
          date: formatBucharestDate(bookingData.date),
          startTime: bookingData.start_interval_time,
          duration: calculateDuration(
            bookingData.start_interval_time,
            bookingData.final_interval_time
          ),
          reason: reason || "Anulare administrativă",
        },
      });
    } catch (emailError) {
      console.error("Error sending admin deletion email:", emailError);
    }

    getIO().emit("programare", { action: "delete", programareId: bookingId });

    return {
      code: 200,
      success: true,
      message: "Booking deleted and notification created successfully",
      deletedBooking: {
        id: bookingId,
        ...bookingData,
      },
      userEmail:
        userData?.google?.email || userData?.email || bookingData.user.email,
    };
  } catch (error) {
    console.error("Error deleting booking:", error);
    return {
      code: 500,
      success: false,
      message: "Error deleting booking",
      error: error.message,
    };
  }
};

// Helper function to calculate duration
const calculateDuration = (startTime, endTime) => {
  const [startHours, startMinutes] = startTime.split(":").map(Number);
  const [endHours, endMinutes] = endTime.split(":").map(Number);

  const startTotalMinutes = startHours * 60 + startMinutes;
  const endTotalMinutes = endHours * 60 + endMinutes;

  return endTotalMinutes - startTotalMinutes;
};

// Get filtered bookings for admin
const getFilteredBookings = async (req, res) => {
  const { searchTerm, showActiveOnly } = req.query;

  try {
    const programariRef = getCollection("programari");
    const snapshot = await programariRef.get();

    if (snapshot.empty) {
      return {
        code: 200,
        success: true,
        bookings: [],
        message: "No bookings found",
      };
    }

    let bookings = [];
    snapshot.forEach((doc) => {
      const data = doc.data();
      // Only include active bookings for Admin page display
      if (data.active && data.active.status === true) {
        bookings.push({
          uid: doc.id,
          ...data,
          userDetails: {
            numeComplet: data.user?.numeComplet || "N/A",
            camera: data.user?.camera || "N/A",
            email: data.user?.email || "N/A",
          },
        });
      }
    });

    // Filter active bookings if requested
    if (showActiveOnly === "true") {
      const currentDate = dayjs().startOf("day");
      bookings = bookings.filter((booking) => {
        const bookingDate = dayjs(booking.date, "DD/MM/YYYY");
        return bookingDate.isSameOrAfter(currentDate);
      });
    }

    // Filter by search term if provided
    if (searchTerm) {
      bookings = bookings.filter((booking) =>
        booking.user?.numeComplet
          ?.toLowerCase()
          .includes(searchTerm.toLowerCase())
      );
    }

    // Sort by date (newest first)
    bookings.sort((a, b) => {
      const dateA = dayjs(a.date, "DD/MM/YYYY");
      const dateB = dayjs(b.date, "DD/MM/YYYY");
      return dateB.diff(dateA);
    });

    return {
      code: 200,
      success: true,
      bookings: bookings,
      message: "Bookings fetched successfully",
    };
  } catch (error) {
    console.error("Error fetching filtered bookings:", error);
    return {
      code: 500,
      success: false,
      message: "Error fetching bookings",
      error: error.message,
    };
  }
};

// Cancel booking with reason (admin only) - sets active.status = false instead of deleting
const cancelProgramareWithReason = async (req, res) => {
  const { bookingId, reason } = req.body;

  try {
    // Get booking details
    const bookingRef = getCollection("programari").doc(bookingId);
    const bookingDoc = await bookingRef.get();

    if (!bookingDoc.exists) {
      return {
        code: 404,
        success: false,
        message: "Booking not found",
      };
    }

    const bookingData = bookingDoc.data();

    // Update the booking to set active.status = false and add cancellation reason
    const updatedData = {
      active: {
        status: false,
        message: reason,
        cancelledAt: new Date(),
        cancelledBy: "admin",
      },
    };

    await bookingRef.update(updatedData);

    // Get user details
    const userRef = getCollection("users").doc(bookingData.user.uid);
    const userDoc = await userRef.get();

    const userData = userDoc.exists ? userDoc.data() : null;

    // Create notification for user to see in MyBooks
    const notificationData = {
      userId: bookingData.user.uid,
      type: "booking_cancelled",
      message: `Programarea ta pentru ${bookingData.machine
        } din data ${formatBucharestDate(bookingData.date)} (${bookingData.start_interval_time
        } - ${bookingData.final_interval_time}) a fost anulată. Motiv: ${reason}`,
      date: bookingData.date,
      machine: bookingData.machine,
      startTime: bookingData.start_interval_time,
      endTime: bookingData.final_interval_time,
      duration:
        bookingData.duration ||
        calculateDuration(
          bookingData.start_interval_time,
          bookingData.final_interval_time
        ),
      reason: reason,
      createdAt: new Date(),
      userDetails: {
        numeComplet: bookingData.user.numeComplet,
        camera: bookingData.user.camera,
        email:
          userData?.google?.email || userData?.email || bookingData.user.email,
      },
    };

    const notificationRef = await getCollection("notifications").add(
      notificationData
    );
    const notification = {
      uid: notificationRef.id,
      ...notificationData,
    };

    // Emit socket event for real-time notification
    getIO().emit("notification", {
      userId: bookingData.user.uid,
      notification: notification,
    });

    // Trimitem email de anulare
    try {
      const { sendDeletedBookingEmail } = await import("./emailService.js");

      // Normalizăm data pentru email
      let normalizedDate = formatBucharestDate(bookingData.date);

      const emailData = {
        to:
          userData?.google?.email || userData?.email || bookingData.user.email,
        fullName: bookingData.user.numeComplet,
        room: bookingData.user.camera,
        machine: bookingData.machine,
        date: normalizedDate,
        startTime: bookingData.start_interval_time,
        duration: calculateDuration(
          bookingData.start_interval_time,
          bookingData.final_interval_time
        ),
        reason: reason,
      };

      await sendDeletedBookingEmail({ body: emailData });
    } catch (emailError) {
      console.error("Error sending cancellation email:", emailError);
      // Nu oprim procesul dacă email-ul nu se trimite
    }

    // Get updated booking data
    const updatedBookingDoc = await bookingRef.get();
    const cancelledBooking = {
      uid: bookingId,
      ...updatedBookingDoc.data(),
    };

    return {
      code: 200,
      success: true,
      message: "Booking cancelled successfully",
      cancelledBooking: cancelledBooking,
      userEmail:
        userData?.google?.email || userData?.email || bookingData.user.email,
    };
  } catch (error) {
    console.error("Error cancelling booking:", error);
    return {
      code: 500,
      success: false,
      message: "Error cancelling booking",
      error: error.message,
    };
  }
};

const runManualCleanup = async (req, res) => {
  const scope = req.body?.scope || "auto";

  try {
    if (!["official", "local", "auto", "remote"].includes(scope)) {
      return {
        code: 400,
        success: false,
        message: "Scope invalid. Folosește official sau local.",
      };
    }

    const { deletedCount, deletedNotifications } =
      await deleteProgramariOlderThanThreeDays(scope);

    return {
      code: 200,
      success: true,
      message: `Ștergere manuală completă pentru scope=${scope}.`,
      deletedProgramari: deletedCount,
      deletedNotifications,
      scope,
    };
  } catch (error) {
    console.error("[Cleanup] Manual run failed:", error);
    return {
      code: 500,
      success: false,
      message: "Curățarea manuală a eșuat.",
      error: error.message,
    };
  }
};

const getLastDryerBooking = async (req, res) => {
  try {
    const requestedMachine = req.query?.machine || req.params?.machine || "Uscator 1";
    const targetMachines = getDryerQueryMachines(requestedMachine);

    let docs = [];
    try {
      const snap = await getCollection("programari")
        .where("machine", "in", targetMachines)
        .get();
      snap.forEach((d) => docs.push(d));
    } catch (queryErr) {
      console.warn("Direct 'in' query failed in getLastDryerBooking, falling back:", queryErr);
      for (const m of targetMachines) {
        try {
          const snap = await getCollection("programari")
            .where("machine", "==", m)
            .get();
          snap.forEach((d) => docs.push(d));
        } catch (err) {
          console.error("Error querying machine bookings:", m, err);
        }
      }
    }

    if (docs.length === 0) {
      return { code: 200, success: true, booking: null };
    }

    const parseBookingTime = (d) => {
      const data = d.data();
      if (Number.isFinite(data.startsAt)) return data.startsAt;
      if (Number.isFinite(data.startTimestamp)) return data.startTimestamp;
      if (data.date && data.start_interval_time) {
        const day = dayjs.tz(`${data.date} ${data.start_interval_time}`, "DD/MM/YYYY HH:mm", BUCURESTI_TZ);
        if (day.isValid()) return day.valueOf();
      }
      if (data.createdAt) {
        const createdDay = toBucharestDayjs(data.createdAt);
        if (createdDay.isValid()) return createdDay.valueOf();
      }
      return 0;
    };

    docs.sort((a, b) => parseBookingTime(b) - parseBookingTime(a));
    const nowMillis = Date.now();
    // Rezervările mai vechi pot avea doar endTimestamp sau doar data + ora de final
    const parseBookingEndTime = (d) => {
      const data = d.data();
      if (Number.isFinite(data.endsAt)) return data.endsAt;
      if (Number.isFinite(data.endTimestamp)) return data.endTimestamp;
      const duration = Number(data.duration || data.durationMinutes);
      if (Number.isFinite(duration) && duration > 0) {
        const start = parseBookingTime(d);
        if (start > 0) return start + duration * 60000;
      }
      if (data.date && data.final_interval_time) {
        const day = dayjs.tz(`${data.date} ${data.final_interval_time}`, "DD/MM/YYYY HH:mm", BUCURESTI_TZ);
        if (day.isValid()) return day.valueOf();
      }
      return null;
    };
    const isCompleted = (d) => {
      const data = d.data();
      if (data.active && data.active.status === false) return true;
      const endsAt = parseBookingEndTime(d);
      return Number.isFinite(endsAt) && endsAt <= nowMillis;
    };
    const completedDocs = docs.filter(isCompleted);
    const latestDoc = completedDocs.length > 0 ? completedDocs[0] : docs[0];
    const bookingData = latestDoc.data();
    let bookingUser = bookingData.user || {};

    if (bookingUser.uid) {
      try {
        const userDoc = await getCollection("users").doc(bookingUser.uid).get();
        if (userDoc.exists) {
          const uData = userDoc.data();
          bookingUser = {
            ...bookingUser,
            numeComplet: uData.numeComplet || uData.displayName || uData.name || bookingUser.numeComplet || "",
            camera: uData.camera || bookingUser.camera || "",
            telefon: uData.telefon || bookingUser.telefon || "",
            email: uData.google?.email || uData.email || bookingUser.email || "",
          };
        }
      } catch (err) {
        console.warn("Unable to enrich last dryer user:", err);
      }
    }

    const booking = { uid: latestDoc.id, ...bookingData, user: bookingUser };
    return { code: 200, success: true, booking };
  } catch (error) {
    console.error("Error getting last dryer booking:", error);
    return { code: 500, success: false, message: "Error", error: error.message };
  }
};

export {
  saveProgramare,
  getAllProgramari,
  getProgramareByUserUid,
  updateProgramare,
  deleteProgramare,
  deleteProgramareWithReason,
  cancelProgramareWithReason,
  getFilteredBookings,
  runManualCleanup,
  getLastDryerBooking,
};
