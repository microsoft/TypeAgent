// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { AddressObject, simpleParser } from "mailparser";
import { email } from "@typeagent/knowledge-processor";
import { readAllText } from "@typeagent/agent-runtime";
import { parseTemporalValue } from "@typeagent/knowpro";

/**
 * Load an email in MIME format
 * @param filePath
 * @returns
 */
export async function importEmlFile(
    filePath: string,
): Promise<email.Email | undefined> {
    const text = await readAllText(filePath);
    if (!text) {
        return undefined;
    }
    return importEmailFromMimeText(text);
}

/**
 * Parse emailText in MIME format
 * @param emailText
 * @returns {email.Email}
 */
export async function importEmailFromMimeText(
    emailText: string,
): Promise<email.Email | undefined> {
    const mimeMail = await simpleParser(emailText);
    if (!mimeMail.text || !mimeMail.from) {
        return undefined;
    }

    const dateHeader = mimeMail.headerLines
        .find((header) => header.key === "date")
        ?.line.replace(/^date:\s*/i, "");
    // RFC 5322 folds long headers onto continuation lines. Unfold before
    // parsing so the source spelling stored for temporal context is usable.
    // An unparseable header must not fail the whole .eml import (mailparser
    // synthesizes a date for it, which is not the sender's stated date).
    let sentOn: ReturnType<typeof parseTemporalValue> | undefined;
    let sentOnRaw: string | undefined;
    if (dateHeader !== undefined) {
        const unfolded = dateHeader.replace(/\r?\n[ \t]+/g, " ");
        try {
            sentOn = parseTemporalValue(unfolded);
            sentOnRaw = unfolded;
        } catch {
            sentOn = undefined;
            sentOnRaw = undefined;
        }
    }
    const email: email.Email = {
        body: mimeMail.text,
        from: importAddress(mimeMail.from)[0],
        to: importAddresses(mimeMail.to),
        cc: importAddresses(mimeMail.cc),
        bcc: importAddresses(mimeMail.bcc),
        subject: mimeMail.subject,
        sentOn: sentOn?.instantUtc,
        sentOnRaw,
    };
    return email;
}

/**
 * Very simple way to get the last response on a thread
 * Consider your own if you want something more robust
 * @param emailText
 * @returns
 */
export function getLastResponseInEmailThread(emailText: string): string {
    const delimiters: string[] = [
        "From:",
        "Sent:",
        "To:",
        "Subject:",
        "-----Original Message-----",
        "----- Forwarded by",
        "________________________________________",
    ];
    if (!emailText) {
        return "";
    }

    let firstDelimiterAt = -1;
    for (const delimiter of delimiters) {
        const index = emailText.indexOf(delimiter);
        if (
            index >= 0 &&
            (firstDelimiterAt == -1 || index < firstDelimiterAt)
        ) {
            firstDelimiterAt = index;
        }
    }

    if (firstDelimiterAt > 0) {
        return emailText.slice(0, firstDelimiterAt).trim();
    }

    return emailText;
}

export async function importForwardedEmailsFromMimeText(
    emailText: string,
): Promise<email.Email[] | undefined> {
    const splitDelimiter = /(?=From:)/i;
    const emailParts = emailText.split(splitDelimiter);
    let emails: email.Email[] | undefined;
    for (const part of emailParts) {
        const email = await importEmailFromMimeText(part);
        if (email) {
            emails ??= [];
            emails.push(email);
        }
    }
    return emails;
}

function importAddresses(
    addresses: AddressObject | AddressObject[] | undefined,
): email.EmailAddress[] | undefined {
    if (addresses) {
        if (Array.isArray(addresses)) {
            const emailAddresses: email.EmailAddress[] = [];
            for (const addr of addresses) {
                emailAddresses.push(...importAddress(addr));
            }
            return emailAddresses;
        } else {
            return importAddress(addresses);
        }
    }
    return undefined;
}

function importAddress(address: AddressObject): email.EmailAddress[] {
    return address.value.map((a) => {
        return {
            displayName: a.name,
            address: a.address,
        };
    });
}
