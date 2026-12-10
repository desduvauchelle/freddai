//! Builds outgoing RFC 822 messages (send, reply, forward, drafts) with `lettre`'s message builder.
use super::wire::R;
use lettre::{
    address::Envelope,
    message::{header::ContentType, Attachment, Mailbox, Message, MultiPart, SinglePart},
};

pub struct Attach {
    pub name: String,
    pub mime: String,
    pub data: Vec<u8>,
}

pub struct Draft {
    pub from: String,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: String,
    pub body: String,
    pub is_html: bool,
    /// With angle brackets, as in the header.
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
    pub attachments: Vec<Attach>,
}

pub struct Built {
    pub raw: Vec<u8>,
    /// The generated Message-ID without angle brackets (what `rfc822msgid:` searches for).
    pub message_id: String,
    /// Bare envelope addresses: To, Cc and Bcc.
    pub recipients: Vec<String>,
}

fn mailbox(field: &str, s: &str) -> R<Mailbox> {
    s.trim()
        .parse::<Mailbox>()
        .map_err(|e| format!("imap: {field}: {s:?} is not an email address: {e}"))
}

/// `keep_bcc` is for drafts (the header must survive in the saved draft); sent mail never carries it.
pub fn build(d: &Draft, keep_bcc: bool) -> R<Built> {
    let from = mailbox("from", &d.from)?;
    let domain = from.email.domain().to_owned();
    let message_id = format!("{}@{domain}", uuid::Uuid::new_v4().simple());
    let mut b = Message::builder()
        .from(from.clone())
        .subject(d.subject.clone())
        .message_id(Some(format!("<{message_id}>")));
    let mut recipients = vec![];
    for (field, list) in [("to", &d.to), ("cc", &d.cc), ("bcc", &d.bcc)] {
        for a in list {
            let mb = mailbox(field, a)?;
            recipients.push(mb.email.to_string());
            b = match field {
                "to" => b.to(mb),
                "cc" => b.cc(mb),
                _ => b.bcc(mb),
            };
        }
    }
    if let Some(r) = &d.in_reply_to {
        b = b.in_reply_to(r.clone());
    }
    if let Some(r) = &d.references {
        b = b.references(r.clone());
    }
    if keep_bcc {
        b = b.keep_bcc();
    }
    let envelope = Envelope::new(
        Some(from.email.clone()),
        if recipients.is_empty() {
            vec![from.email.clone()]
        } else {
            recipients.iter().filter_map(|r| r.parse().ok()).collect()
        },
    )
    .map_err(|e| format!("imap: bad envelope: {e}"))?;
    b = b.envelope(envelope);
    let body = if d.is_html {
        SinglePart::html(d.body.clone())
    } else {
        SinglePart::plain(d.body.clone())
    };
    let msg = if d.attachments.is_empty() {
        b.singlepart(body)
    } else {
        let mut mp = MultiPart::mixed().singlepart(body);
        for a in &d.attachments {
            let ct = ContentType::parse(&a.mime).map_err(|e| {
                format!(
                    "imap: attachment {}: bad mime type {:?}: {e}",
                    a.name, a.mime
                )
            })?;
            mp = mp.singlepart(Attachment::new(a.name.clone()).body(a.data.clone(), ct));
        }
        b.multipart(mp)
    }
    .map_err(|e| format!("imap: cannot build the message: {e}"))?;
    Ok(Built {
        raw: msg.formatted(),
        message_id,
        recipients,
    })
}
