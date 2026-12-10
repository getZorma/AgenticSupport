-- Eigener Absendername für E-Mails eines Agenten (Anzeigename im Postfach des Empfängers). Leer = Name des Agenten.
alter table agents add column email_sender_name text;
